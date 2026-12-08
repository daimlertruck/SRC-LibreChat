import type { AnyBulkWriteOperation, Model } from 'mongoose';
import type { IAgent, IConversation, IMessage } from '~/types';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';

export type AgentUsageRefresh = {
  windowDays: number;
  now?: Date;
};

export type TrendingMethods = {
  refreshAgentUsage: (options: AgentUsageRefresh) => Promise<{ ranked: number }>;
};

type UserRow = { _id: string; users: number; lastUsedAt: Date };
type ConversationRow = { _id: string; conversations: number };
type Usage = { users: number; conversations: number; lastUsedAt?: Date };

const dayMs = 24 * 60 * 60 * 1000;
const conversationCap = 1_000_000;

export const usageScore = ({ users, conversations }: Usage): number =>
  users * conversationCap + Math.min(conversations, conversationCap - 1);

export function createTrendingMethods(mongoose: typeof import('mongoose')): TrendingMethods {
  async function refreshAgentUsage({ windowDays, now = new Date() }: AgentUsageRefresh) {
    const Agent = mongoose.models.Agent as Model<IAgent>;
    const Message = mongoose.models.Message as Model<IMessage>;
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const tenant = tenantPartitionFilter('refreshAgentUsage');
    const window = { $gte: new Date(now.getTime() - windowDays * dayMs), $lte: now };

    const [userRows, conversationRows] = await Promise.all([
      Message.aggregate<UserRow>([
        {
          $match: {
            ...tenant,
            insightsAgentId: { $nin: ['', null] },
            createdAt: window,
            isCreatedByUser: true,
            isTemporary: { $ne: true },
          },
        },
        {
          $group: {
            _id: { agent: '$insightsAgentId', user: '$user' },
            lastUsedAt: { $max: '$createdAt' },
          },
        },
        { $group: { _id: '$_id.agent', users: { $sum: 1 }, lastUsedAt: { $max: '$lastUsedAt' } } },
      ]),
      Conversation.aggregate<ConversationRow>([
        {
          $match: {
            ...tenant,
            isTemporary: { $ne: true },
            subagentThread: { $exists: false },
            createdAt: window,
          },
        },
        {
          $group: {
            _id: { $ifNull: ['$initial_agent_id', '$agent_id'] },
            conversations: { $sum: 1 },
          },
        },
        { $match: { _id: { $nin: [null, ''] } } },
      ]),
    ]);

    const usage = new Map<string, Usage>();
    for (const { _id, users, lastUsedAt } of userRows) {
      usage.set(_id, { users, conversations: 0, lastUsedAt });
    }
    for (const { _id, conversations } of conversationRows) {
      usage.set(_id, { users: 0, ...usage.get(_id), conversations });
    }

    const writes: AnyBulkWriteOperation[] = [...usage].flatMap(([id, entry]) => {
      const score = usageScore(entry);
      return [
        {
          updateOne: {
            filter: { ...tenant, id, usageScore: { $ne: score } },
            update: { $set: { usageScore: score, usageRefreshedAt: now } },
          },
        },
        {
          updateOne: {
            filter: { ...tenant, id },
            update: {
              $set: {
                recentUsers: entry.users,
                recentConversations: entry.conversations,
                ...(entry.lastUsedAt && { lastUsedAt: entry.lastUsedAt }),
              },
            },
          },
        },
      ];
    });
    if (writes.length > 0) {
      await tenantSafeBulkWrite(Agent, writes, { ordered: false, timestamps: false });
    }
    await Agent.updateMany(
      { ...tenant, id: { $nin: [...usage.keys()] }, usageScore: { $gt: 0 } },
      {
        $set: { usageScore: 0, recentUsers: 0, recentConversations: 0, usageRefreshedAt: now },
      },
      { timestamps: false },
    );
    await Agent.updateMany(
      { ...tenant, usageScore: { $exists: false } },
      { $set: { usageScore: 0 } },
      { timestamps: false },
    );
    return { ranked: usage.size };
  }

  return { refreshAgentUsage };
}
