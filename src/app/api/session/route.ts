import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { z } from 'zod';
import SessionManager from '@/lib/auth/session-manager';
import { createAuthOptions } from '@/lib/auth/nextauth-options';
import { getDefaultAccountStore } from '@/lib/auth/account-store';
import { applyPrivateNoStoreHeaders, authorizeAccountAction } from '@/lib/auth/access';
import type { UserPreferences } from '@/types';

const sessionManager = SessionManager.getInstance();

const PreferencesUpdateSchema = z.object({
  theme: z.enum(['light', 'dark']).optional(),
  defaultProviders: z.array(z.string()).optional(),
  chatViewMode: z.enum(['tabs', 'quad', 'comparison']).optional(),
  autoSave: z.boolean().optional(),
  notifications: z
    .object({
      email: z.boolean().optional(),
      browser: z.boolean().optional(),
      apiAlerts: z.boolean().optional(),
    })
    .optional(),
});

const ApiKeySchema = z.object({
  providerId: z.string().min(1),
  apiKey: z.string().min(1),
});

function sanitizePreferences(preferences: UserPreferences) {
  const configuredProviders = Object.keys(preferences.apiKeys ?? {}).sort();
  return {
    theme: preferences.theme,
    defaultProviders: preferences.defaultProviders,
    chatViewMode: preferences.chatViewMode,
    autoSave: preferences.autoSave,
    notifications: preferences.notifications,
    configuredProviders,
  };
}

function privateJson(body: unknown, status: number = 200) {
  return applyPrivateNoStoreHeaders(NextResponse.json(body, { status }));
}

async function requireAuthorizedAccount() {
  const authOptions = createAuthOptions();
  const authSession = (await getServerSession(authOptions)) as
    | ({
        user?: { id?: string; sessionVersion?: number };
        revoked?: boolean;
      } & Record<string, unknown>)
    | null;

  const decision = await authorizeAccountAction(getDefaultAccountStore(), {
    accountId: authSession?.user?.id,
    sessionVersion: authSession?.user?.sessionVersion,
    revoked: authSession?.revoked,
  });

  return decision;
}

export async function GET(request: NextRequest) {
  try {
    const auth = await requireAuthorizedAccount();
    if (!auth.allowed) {
      return privateJson({ success: false, error: auth.reason }, auth.status);
    }

    const sessionId = request.nextUrl.searchParams.get('sessionId');
    let userSession;

    if (sessionId) {
      userSession = sessionManager.getSession(sessionId);
      if (userSession && userSession.userId !== auth.account.id) {
        return privateJson({ success: false, error: 'Access denied' }, 403);
      }
    }

    if (!userSession) {
      userSession = sessionManager.createSession(auth.account.id);
    }

    return privateJson({
      success: true,
      session: {
        id: userSession.id,
        preferences: sanitizePreferences(userSession.preferences),
        apiUsage: userSession.apiUsage,
        chatSessions: userSession.chatSessions.length,
        createdAt: userSession.createdAt,
        updatedAt: userSession.updatedAt,
      },
    });
  } catch (error) {
    console.error('Session GET error:', error);
    return privateJson({ success: false, error: 'Failed to get session' }, 500);
  }
}

export async function PUT(request: NextRequest) {
  try {
    const auth = await requireAuthorizedAccount();
    if (!auth.allowed) {
      return privateJson({ success: false, error: auth.reason }, auth.status);
    }

    const sessionId = request.nextUrl.searchParams.get('sessionId');
    if (!sessionId) {
      return privateJson({ success: false, error: 'Session ID is required' }, 400);
    }

    const body = await request.json();
    const validatedData = PreferencesUpdateSchema.parse(body);

    const existingSession = sessionManager.getSession(sessionId);
    if (!existingSession) {
      return privateJson({ success: false, error: 'Session not found' }, 404);
    }
    if (existingSession.userId !== auth.account.id) {
      return privateJson({ success: false, error: 'Access denied' }, 403);
    }

    sessionManager.updatePreferences(sessionId, validatedData as Partial<UserPreferences>);
    const updatedSession = sessionManager.getSession(sessionId);

    return privateJson({
      success: true,
      preferences: updatedSession ? sanitizePreferences(updatedSession.preferences) : null,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return privateJson(
        { success: false, error: 'Invalid request data', details: error.issues },
        400
      );
    }
    console.error('Session PUT error:', error);
    return privateJson({ success: false, error: 'Failed to update session' }, 500);
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthorizedAccount();
    if (!auth.allowed) {
      return privateJson({ success: false, error: auth.reason }, auth.status);
    }

    const sessionId = request.nextUrl.searchParams.get('sessionId');
    if (!sessionId) {
      return privateJson({ success: false, error: 'Session ID is required' }, 400);
    }

    const body = await request.json();
    const { providerId, apiKey } = ApiKeySchema.parse(body);

    const existingSession = sessionManager.getSession(sessionId);
    if (!existingSession) {
      return privateJson({ success: false, error: 'Session not found' }, 404);
    }
    if (existingSession.userId !== auth.account.id) {
      return privateJson({ success: false, error: 'Access denied' }, 403);
    }

    sessionManager.storeApiKey(sessionId, providerId, apiKey);

    return privateJson({
      success: true,
      message: `API key stored for ${providerId}`,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return privateJson(
        { success: false, error: 'Invalid request data', details: error.issues },
        400
      );
    }
    console.error('Session POST error:', error);
    return privateJson({ success: false, error: 'Failed to store API key' }, 500);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const auth = await requireAuthorizedAccount();
    if (!auth.allowed) {
      return privateJson({ success: false, error: auth.reason }, auth.status);
    }

    const sessionId = request.nextUrl.searchParams.get('sessionId');
    if (!sessionId) {
      return privateJson({ success: false, error: 'Session ID is required' }, 400);
    }

    const existingSession = sessionManager.getSession(sessionId);
    if (existingSession && existingSession.userId !== auth.account.id) {
      return privateJson({ success: false, error: 'Access denied' }, 403);
    }

    const success = sessionManager.deleteSession(sessionId);
    return privateJson({
      success,
      message: success ? 'Session deleted' : 'Session not found',
    });
  } catch (error) {
    console.error('Session DELETE error:', error);
    return privateJson({ success: false, error: 'Failed to delete session' }, 500);
  }
}
