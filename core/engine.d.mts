export interface IssueDelivery { content: string; meta: Record<string, string>; }
export interface IssueSubscriptionStatus { repo: string; issue: number; mode: 'bot' | 'updates'; connected: boolean; cursor?: number; openRequests?: (string | number)[]; }
export interface IssueStatus { session: string; subscriptions: IssueSubscriptionStatus[]; error?: string; }
export interface ReplyFooter { model?: string; thinking?: string; used?: number; window?: number; }
export interface IssueTool { name: string; description: string; inputSchema: Record<string, unknown>; }
export interface IssueToolResult { content: { type: 'text'; text: string }[]; isError?: boolean; }
export interface IssueEngine { start(): Promise<void>; stop(): Promise<void>; callTool(name: string, args?: Record<string, unknown>): Promise<IssueToolResult>; getStatus(): IssueStatus; sync(repo: string, issue: number): Promise<{ events: number; cursor: number | null }>; }
export const ISSUE_TOOLS: IssueTool[];
export function createIssueEngine(options: {
  agent: { agent: string; id: string };
  session?: string;
  stateDir?: string;
  env?: Record<string, string | undefined>;
  deliver: (delivery: IssueDelivery) => Promise<void>;
  onStatus?: (status: IssueStatus) => void;
  replyFooter?: () => ReplyFooter | Promise<ReplyFooter>;
  log?: (...args: unknown[]) => void;
  /** One-shot: no long polls, registrations left alone on stop, reactions awaited on stop; use sync() to process events. */
  once?: boolean;
  /** Once mode: whether the caller's poller is connected for "<repo>#<issue>" (shown by issue_subscriptions). */
  connected?: (key: string) => boolean;
  /** Once mode: what the caller's poller for "<repo>#<issue>" is doing ("listening", "starting", "retrying (…)"), shown by the tools. */
  listener?: (key: string) => string | undefined;
  onNoCompact?: (request: Record<string, unknown>) => unknown;
}): IssueEngine;
