import type { WorkspaceDO } from './workspace';
import type { MailboxDO } from './mailbox';

export const RELEASE = '0.9.2';
export const USER_AGENT = `W-Mail/${RELEASE}`;

export interface Env {
  DIRECTORY: DurableObjectNamespace<WorkspaceDO>;
  MAILBOX: DurableObjectNamespace<MailboxDO>;
  RAW: R2Bucket;
  EMAIL: SendEmail;
  ASSETS: Fetcher;
  VERSION: WorkerVersionMetadata;
  APP_ORIGIN: string;
  MAIL_DOMAIN: string;
  MAIL_DOMAINS?: string;
  FLEET_PROJECT_IDS?: string;
  SEND_RATE_POLICIES?: string;
  W_ID_SSO_URL: string;
  W_ID_CLIENT_ID: string;
  W_ID_ACCOUNT_KEY?: string;
  W_ID_DELIVERY_KEY?: string;
  W_ID_DELIVERY_MAILBOX_ID?: string;
  SESSION_KEY: string;
  ORIGIN_KEY?: string;
  ROUTING_ZONE_ID?: string;
  ROUTING_API_TOKEN?: string;
  SENDING_ENABLED: string;
  MAX_MAILBOXES: string;
  DAILY_RECIPIENT_LIMIT: string;
  W_RADAR_ENABLED?: string;
  W_RADAR_WORKSPACE_ID?: string;
  W_RADAR_PROJECT_ID?: string;
  W_RADAR_REGION?: string;
  W_RADAR_ENVIRONMENT?: string;
  W_RADAR_BROWSER_BEHAVIOR?: string;
  W_RADAR_BROWSER_PERFORMANCE?: string;
  W_RADAR_BROWSER_ERRORS?: string;
  W_RADAR_BROWSER_NETWORK?: string;
  W_RADAR_BROWSER_HEARTBEAT_MS?: string;
  W_RADAR_CODE?: string;
  W_RADAR_ENDPOINT?: string;
  W_RADAR_URL?: string;
  W_RADAR_ORIGIN?: string;
  SERVICE_NAME?: string;
}

export type Scope = 'mailboxes:create' | 'messages:read' | 'messages:write' | 'drafts:write' | 'messages:send';
export const SCOPES: Scope[] = ['mailboxes:create', 'messages:read', 'messages:write', 'drafts:write', 'messages:send'];
export const PROJECT_MAIL_SCOPES = ['mail:provision', 'mail:read', 'mail:write', 'mail:send'] as const;
export type ProjectMailScope = typeof PROJECT_MAIL_SCOPES[number];
export interface PersonalPrincipal { kind: 'user' | 'bot'; userId: string; grantId?: string; sessionHash?: string }
export interface ProjectPrincipal {
  kind: 'project'; projectId: string; keyId: string; keyDigest: string;
  // Chosen from the initial introspection, only for the general live-key check.
  // Each operation rechecks its own required scope against W-ID's current row.
  accessScope: ProjectMailScope;
}
export interface BusinessPrincipal { kind: 'business'; userId: string; grantId?: string; sessionHash?: string }
export type Principal = PersonalPrincipal | ProjectPrincipal | BusinessPrincipal;
export type PublicPrincipal = Omit<PersonalPrincipal | BusinessPrincipal, 'sessionHash'> | Pick<ProjectPrincipal, 'kind' | 'projectId'> | {kind:'system';producer:'w-id';projectId:string};
export interface Preferences { theme: 'outlook' | 'gmail'; density: 'comfortable' | 'compact' }
export interface Mailbox {
  id: string; address: string; ownerId: string; ownerKind?: 'user' | 'project'; scopeId: string; label: string;
  createdByGrant?: string; members: Record<string, Scope[]>; createdAt: number;
}
export interface Grant {
  id: string; ownerId: string; name: string; tokenHash: string; scopes: Scope[];
  mailboxIds: string[]; allowCreated: boolean; recipientMode: 'reply' | 'allowlist' | 'any';
  recipients: string[]; dailyLimit: number; expiresAt: number; revokedAt?: number; createdAt: number;
}
export interface BusinessGrant {
  id: string; ownerId: string; name: string; tokenHash: string; purpose: 'business-read'; scopes: ['business:read'];
  expiresAt: number; revokedAt?: number; createdAt: number;
}
export type StoredGrant = Grant | BusinessGrant;
export interface ReadAudit { kind: 'message' | 'body' | 'raw' | 'attachment' | 'thread' | 'messages' | 'sends'; id?: string }
export interface SessionIdentity { sub: string; name?: string | null; email?: string | null }
export interface Session { userId: string; name: string; email: string; token: string; csrf: string; expiresAt: number }
export interface DeliveryContext {eventId:string;eventType:string;attemptId:string}
export interface RecipientTarget {userId:string;address:string;mailboxId:string|null;source:'w-mail'|'verified-email'}
export interface SendContent { to: string[]; cc?: string[]; bcc?: string[]; subject: string; text: string; html?:string; inReplyTo?: string; context?:DeliveryContext;
  recipientTarget?:RecipientTarget;
  attachments?: { filename: string; type: string; key: string; size: number }[] }
export interface SendReview {
  state:'pending'|'approved'|'rejected';reason:'platform_frequency';requestedAt:number;decidedAt?:number;decidedBy?:string;
}
export interface SendJob {
  id: string; mailboxId: string; actor: Principal; content: SendContent; payloadHash: string;
  operationId?: string; review?: SendReview; mappingPending?: true;
  status: 'queued' | 'submitting' | 'submitted' | 'unknown' | 'failed' | 'cancelled';
  createdAt: number; updatedAt: number; providerId?: string; error?: string; context?: DeliveryContext;
  recipients: Record<string, { status: string; at: number }>;
}
export type PublicSendJob = Omit<SendJob, 'actor' | 'content' | 'payloadHash' | 'mappingPending'> & {
  actor: PublicPrincipal; content?: SendContent; payloadHash?: string; recipientUserId?: string;
};
export const SEND_STATUSES=['queued','submitting','submitted','unknown','failed','cancelled'] as const;
export const DELIVERY_STATUSES=['queued','delivered','deferred','bounced','failed','rejected','complained'] as const;
export interface SendHistoryOptions {
  cursor?:string;limit?:number;createdFrom?:number;createdTo?:number;
  status?:typeof SEND_STATUSES[number];deliveryStatus?:typeof DELIVERY_STATUSES[number];
}
export interface SystemDeliveryInput extends DeliveryContext {expiresAt:number;to:string;subject:string;text?:string;html?:string}
export interface SystemDeliveryReceipt extends DeliveryContext {
  id:string;mailboxId:string;projectId:string;category:'security';status:'submitting'|'submitted'|'failed'|'unknown'|'cancelled';
  createdAt:number;updatedAt:number;providerId?:string;error?:string;delivery:{status:string;at:number};
}
export interface SystemDeliveryRecord extends SystemDeliveryReceipt {operationId:string;fingerprint:string;recipientDigest:string;expiresAt:number;mappingPending?:true}
export interface DeliveryEvent {
  type: string;
  source: { type: string; domain: string };
  payload: { eventId: string; messageId: string; recipient: string; terminal?: boolean; delivery?: { status: string } };
  metadata?: { eventTimestamp?: string };
}
