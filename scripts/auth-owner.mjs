import { PostgresAccountStore } from '../src/lib/auth/account-store.ts';

const [command, target, ...extra] = process.argv.slice(2);
const commands = ['invite', 'revoke-invite', 'suspend', 'restore'];
const connectionString = process.env.DATABASE_URL?.trim();

if (!commands.includes(command) || !target?.trim() || extra.length) {
  console.error('Usage: npm run auth:owner -- {invite <email> | revoke-invite <invite-id> | suspend <email> | restore <email>}');
  process.exitCode = 1;
} else if (!connectionString) {
  console.error('DATABASE_URL is required for account administration.');
  process.exitCode = 1;
} else {
  const store = new PostgresAccountStore(connectionString);
  try {
    if (command === 'invite') {
      const { invitation } = await store.createInvitation({ email: target, invitedBy: null });
      console.log(`Created ${invitation.id} for ${invitation.email} (expires ${invitation.expiresAt}).`);
    } else if (command === 'revoke-invite') {
      if (!await store.revokeInvitation({ invitationId: target })) {
        throw new Error('No pending invitation with that ID.');
      }
      console.log(`Revoked ${target}.`);
    } else {
      const account = await store.getAccountByEmail(target);
      const updated = account && (command === 'suspend'
        ? await store.suspendAccount(account.id)
        : await store.restoreAccount(account.id));
      if (!updated) throw new Error('No account eligible for that action.');
      console.log(`${updated.email} is ${updated.status}.`);
    }
  } catch (error) {
    console.error(error.code ? `Account administration failed (${error.code}).` : error.message);
    process.exitCode = 1;
  } finally {
    await store.close();
  }
}
