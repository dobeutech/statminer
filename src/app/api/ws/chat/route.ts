import { NextRequest } from 'next/server';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import { createServer } from 'http';
import { parse } from 'url';
import { WebSocketMessage, ChatRequestSchema } from '@/types';
import { sendToLLMProviders } from '@/lib/llm-providers';
import { accountDenial, authorizeSocketAccount, requireAuthorizedAccount } from '@/lib/auth/require-account';
import { z } from 'zod';
import logger from '@/lib/logger';

let io: SocketIOServer | undefined;

function checkSocketAccount(socket: Socket) {
  const request = new NextRequest('http://localhost/api/ws/chat', {
    headers: { cookie: socket.request.headers.cookie ?? '' },
  });
  return authorizeSocketAccount(request);
}

const initializeSocketIO = () => {
  if (!io) {
    const httpServer = createServer();
    io = new SocketIOServer(httpServer, {
      cors: {
        origin: process.env.NODE_ENV === 'production' 
          ? process.env.NEXTAUTH_URL 
          : "http://localhost:3000",
        methods: ["GET", "POST"],
        credentials: true,
      },
      transports: ['websocket', 'polling'],
    });

    io.use(async (socket, next) => {
      try {
        const auth = await checkSocketAccount(socket);
        if (!auth.allowed) return next(new Error('Authentication required'));
        socket.data.roomScope = `${auth.account.id}:${auth.account.sessionVersion}`;
        next();
      } catch (error) {
        logger.error({ err: error }, 'Socket account check failed');
        next(new Error('Authentication required'));
      }
    });

    io.on('connection', (socket) => {
      logger.info({ socketId: socket.id }, 'Client connected');

      socket.use(async (_packet, next) => {
        try {
          const auth = await checkSocketAccount(socket);
          if (auth.allowed) return next();
        } catch (error) {
          logger.error({ err: error }, 'Socket account check failed');
        }
        socket.disconnect(true);
        next(new Error('Authentication required'));
      });

      const room = (sessionId: string) => `${socket.data.roomScope}:${sessionId}`;
      socket.on('join-session', (sessionId: string) => {
        socket.join(room(sessionId));
        logger.info({ socketId: socket.id, sessionId }, 'Socket joined session');
      });

      socket.on('leave-session', (sessionId: string) => {
        socket.leave(room(sessionId));
        logger.info({ socketId: socket.id, sessionId }, 'Socket left session');
      });

      socket.on('chat-message', async (data: WebSocketMessage) => {
        try {
          const validatedData = ChatRequestSchema.parse(data.payload);
          await handleChatMessage(socket, validatedData, data.sessionId ? room(data.sessionId) : undefined);
          
        } catch (error) {
          logger.error({ err: error }, 'Chat message error');
          socket.emit('error', {
            type: 'validation_error',
            message: error instanceof z.ZodError 
              ? 'Invalid message format' 
              : 'Failed to process message',
            details: error instanceof z.ZodError ? error.issues : undefined,
          });
        }
      });

      socket.on('disconnect', () => {
        logger.info({ socketId: socket.id }, 'Client disconnected');
      });
    });
  }
  
  return io;
};

async function handleChatMessage(
  socket: Socket,
  data: z.infer<typeof ChatRequestSchema>, 
  sessionId?: string
) {
  const { message, providers, streaming } = data;

  // Send acknowledgment
  socket.emit('message-received', {
    messageId: `msg-${Date.now()}`,
    timestamp: new Date().toISOString(),
  });

  try {
    if (streaming) {
      // Handle streaming responses
      await sendToLLMProviders(
        message,
        providers,
        {
          onStream: (providerId: string, chunk: string, isComplete: boolean) => {
            socket.emit('stream-chunk', {
              providerId,
              chunk,
              isComplete,
              timestamp: new Date().toISOString(),
            });
            
            // Also emit to session room if available
            if (sessionId) {
              socket.to(sessionId).emit('stream-chunk', {
                providerId,
                chunk,
                isComplete,
                timestamp: new Date().toISOString(),
              });
            }
          },
          onComplete: (providerId: string, response: string, metadata: any) => {
            socket.emit('message-complete', {
              providerId,
              response,
              metadata,
              timestamp: new Date().toISOString(),
            });
          },
          onError: (providerId: string, error: string) => {
            socket.emit('provider-error', {
              providerId,
              error,
              timestamp: new Date().toISOString(),
            });
          },
        }
      );
    } else {
      // Handle batch responses
      const responses = await sendToLLMProviders(message, providers);
      
      socket.emit('batch-responses', {
        responses,
        timestamp: new Date().toISOString(),
      });
    }
  } catch (error) {
    logger.error({ err: error }, 'LLM Provider error');
    socket.emit('error', {
      type: 'provider_error',
      message: 'Failed to get response from AI providers',
      timestamp: new Date().toISOString(),
    });
  }
}

// WebSocket upgrade handler for Next.js
export async function GET(req: NextRequest) {
  const { pathname } = parse(req.url || '');
  
  if (pathname === '/api/ws/chat') {
    try {
      const auth = await requireAuthorizedAccount();
      if (!auth.allowed) return accountDenial(auth);
      initializeSocketIO();
      
      return new Response(
        JSON.stringify({
          message: 'WebSocket server initialized',
          endpoint: '/api/ws/chat',
          transports: ['websocket', 'polling'],
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
          },
        }
      );
    } catch (error) {
      logger.error({ err: error }, 'WebSocket initialization error');
      return new Response(
        JSON.stringify({
          error: 'Failed to initialize WebSocket server',
        }),
        {
          status: 500,
          headers: {
            'Content-Type': 'application/json',
          },
        }
      );
    }
  }
  
  return new Response('Not Found', { status: 404 });
}

// Handle Socket.IO polling fallback
export async function POST(req: NextRequest) {
  const { pathname, query } = parse(req.url || '', true);
  
  if (pathname === '/api/ws/chat' && query.transport === 'polling') {
    try {
      const auth = await requireAuthorizedAccount();
      if (!auth.allowed) return accountDenial(auth);
      initializeSocketIO();
      // Handle Socket.IO polling requests
      return new Response('OK', { status: 200 });
    } catch (error) {
      return new Response('Internal Server Error', { status: 500 });
    }
  }
  
  return new Response('Not Found', { status: 404 });
}
