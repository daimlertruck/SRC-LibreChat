import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createTrendingMethods, usageScore } from './trending';
import { tenantStorage } from '../config/tenantContext';
import { createAgentMethods } from './agent';
import { createModels } from '../models';

let server: MongoMemoryServer;
const now = new Date(Date.now() - 60_000);
const dayMs = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(now.getTime() - days * dayMs);
const author = new mongoose.Types.ObjectId();
const { refreshAgentUsage } = createTrendingMethods(mongoose);
const agents = createAgentMethods(mongoose, {
  removeAllPermissions: async () => {},
  getActions: async () => [],
  getSoleOwnedResourceIds: async () => [],
  getUserPrincipals: async () => [],
  findAccessibleResources: async () => [],
});

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  await mongoose.models.Agent.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  const collections = (await mongoose.connection.db?.collections()) ?? [];
  await Promise.all(collections.map((collection) => collection.deleteMany({})));
});

const addAgents = (...ids: string[]) =>
  mongoose.models.Agent.collection.insertMany(
    ids.map((id, index) => ({
      id,
      name: id,
      provider: 'openAI',
      model: 'model',
      author,
      createdAt: new Date(now.getTime() - index * 1000),
      updatedAt: now,
    })),
  );

let sequence = 0;
const use = async (
  agentId: string,
  user: string,
  createdAt: Date,
  fields: Record<string, unknown> = {},
) => {
  sequence += 1;
  const conversationId = `chat-${sequence}`;
  await mongoose.models.Conversation.collection.insertOne({
    conversationId,
    user,
    initial_agent_id: agentId,
    createdAt,
    ...fields,
  });
  await mongoose.models.Message.collection.insertOne({
    messageId: `message-${sequence}`,
    conversationId,
    user,
    isCreatedByUser: true,
    insightsAgentId: agentId,
    createdAt,
    ...fields,
  });
};

const stored = async (id: string, tenantId?: string) =>
  mongoose.models.Agent.findOne({ id, tenantId: tenantId ?? { $exists: false } })
    .select('+usageScore +recentUsers +recentConversations +lastUsedAt')
    .lean<{ usageScore?: number; recentUsers?: number; recentConversations?: number }>();

const accessible = async () =>
  (await mongoose.models.Agent.find({}, { _id: 1 }).lean<{ _id: mongoose.Types.ObjectId }[]>()).map(
    ({ _id }) => _id,
  );

const trendingIds = async () => {
  const accessibleIds = await accessible();
  const { data } = await agents.getListAgentsByAccess({ accessibleIds, sort: 'trending' });
  return data.map(({ id }) => id);
};

describe('Marketplace trending', () => {
  it('ranks agents by how many people used them recently, not by message volume', async () => {
    await addAgents('heavy', 'broad', 'idle');
    for (let index = 0; index < 20; index += 1) await use('heavy', 'one-user', daysAgo(1));
    for (const user of ['a', 'b', 'c']) await use('broad', user, daysAgo(2));

    await refreshAgentUsage({ windowDays: 7, now });

    expect(await stored('broad')).toEqual(
      expect.objectContaining({ recentUsers: 3, recentConversations: 3 }),
    );
    expect(await stored('heavy')).toEqual(
      expect.objectContaining({ recentUsers: 1, recentConversations: 20 }),
    );
    expect(await trendingIds()).toEqual(['broad', 'heavy', 'idle']);
  });

  it('breaks a tie in users by the conversations started in the window', async () => {
    await addAgents('fewer', 'more');
    await use('fewer', 'a', daysAgo(1));
    await use('fewer', 'b', daysAgo(1));
    await use('more', 'a', daysAgo(1));
    await use('more', 'b', daysAgo(1));
    await use('more', 'b', daysAgo(2));

    await refreshAgentUsage({ windowDays: 7, now });

    expect(await trendingIds()).toEqual(['more', 'fewer']);
    expect((await stored('more'))?.usageScore).toBe(usageScore({ users: 2, conversations: 3 }));
  });

  it('counts only recent, saved chats of the same tenant', async () => {
    await addAgents('agent');
    await use('agent', 'old', daysAgo(10));
    await use('agent', 'temporary', daysAgo(1), { isTemporary: true });
    await use('agent', 'elsewhere', daysAgo(1), { tenantId: 'tenant-b' });
    await use('agent', 'counted', daysAgo(1));

    await refreshAgentUsage({ windowDays: 7, now });

    expect(await stored('agent')).toEqual(
      expect.objectContaining({ recentUsers: 1, recentConversations: 1 }),
    );
    expect(await stored('agent', 'tenant-b')).toBeNull();
  });

  it('scores the tenant of the request only', async () => {
    await addAgents('agent');
    await mongoose.models.Agent.collection.insertOne({
      id: 'agent',
      name: 'agent',
      provider: 'openAI',
      model: 'model',
      author,
      tenantId: 'tenant-b',
      createdAt: now,
      updatedAt: now,
    });
    await use('agent', 'here', daysAgo(1));
    for (const user of ['a', 'b']) await use('agent', user, daysAgo(1), { tenantId: 'tenant-b' });

    await tenantStorage.run({ tenantId: 'tenant-b' }, async () =>
      refreshAgentUsage({ windowDays: 7, now }),
    );

    expect(await stored('agent', 'tenant-b')).toEqual(
      expect.objectContaining({ recentUsers: 2, recentConversations: 2 }),
    );
    expect((await stored('agent'))?.recentUsers).toBeUndefined();
  });

  it('drops an agent nobody uses any more back to zero', async () => {
    await addAgents('agent');
    await use('agent', 'a', daysAgo(1));
    await refreshAgentUsage({ windowDays: 7, now });
    expect((await stored('agent'))?.usageScore).toBeGreaterThan(0);

    await refreshAgentUsage({ windowDays: 7, now: new Date(now.getTime() + 8 * dayMs) });

    expect(await stored('agent')).toEqual(
      expect.objectContaining({ usageScore: 0, recentUsers: 0, recentConversations: 0 }),
    );
  });

  it('lists agents that were never scored and restarts a walk the ranking moved under', async () => {
    await addAgents('first', 'second', 'third');
    await use('second', 'a', daysAgo(1));
    await refreshAgentUsage({ windowDays: 7, now });
    await mongoose.models.Agent.collection.insertOne({
      id: 'unscored',
      name: 'unscored',
      provider: 'openAI',
      model: 'model',
      author,
      createdAt: now,
      updatedAt: now,
    });
    const accessibleIds = await accessible();

    const firstPage = await agents.getListAgentsByAccess({
      accessibleIds,
      sort: 'trending',
      limit: 1,
    });
    expect(firstPage.data.map(({ id }) => id)).toEqual(['second']);
    expect((await stored('unscored'))?.usageScore).toBe(0);
    expect(firstPage.data[0]).not.toHaveProperty('usageScore');

    const secondPage = await agents.getListAgentsByAccess({
      accessibleIds,
      sort: 'trending',
      limit: 10,
      after: firstPage.after,
    });
    expect(secondPage.data.map(({ id }) => id).sort()).toEqual(['first', 'third', 'unscored']);

    await use('third', 'b', new Date());
    await refreshAgentUsage({ windowDays: 7, now: new Date(Date.now() + 1000) });
    await expect(
      agents.getListAgentsByAccess({
        accessibleIds,
        sort: 'trending',
        limit: 10,
        after: firstPage.after,
      }),
    ).rejects.toMatchObject({ code: 'AGENT_SORT_CURSOR_INVALID' });
  });
});
