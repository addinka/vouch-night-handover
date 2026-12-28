export type Priority = 'act' | 'pending' | 'fyi';

export type ItemState =
  | 'still_open'
  | 'newly_resolved'
  | 'new_tonight'
  | 'resolved_earlier';

export interface HotelConfig {
  id: string;
  name: string;
  timezone: string;
  rooms?: number;
}

export interface RawEvent {
  id: string;
  timestamp: string;
  type?: string;
  room?: string | null;
  guest?: string | null;
  description: string;
  status?: string;
}

export interface HandoverRequest {
  hotel: HotelConfig;
  events: RawEvent[];
  proseText: string;
  morningDate: string;
}

export interface SourceEntry {
  text: string;
  kind: 'event' | 'prose';
  timestamp: string;
  room?: string | null;
  guest?: string | null;
  type?: string;
  status?: string;
  shiftLabel?: string;
}

export interface HandoverItem {
  text: string;
  priority: Priority;
  state: ItemState;
  refs: string[];
  category?: string;
  room?: string | null;
  flags?: string[];
}

export interface HandoverResponse {
  morningDate: string;
  hotel?: {
    id: string;
    name: string;
    timezone: string;
  };
  shiftCutoff?: string;
  items: HandoverItem[];
  sources: Record<string, SourceEntry>;
  warnings: string[];
}

export interface NormalizedRecord {
  id: string;
  kind: 'event' | 'prose';
  timestamp: string;
  timestampMs: number;
  type: string;
  room: string | null;
  roomsMentioned: string[];
  guest: string | null;
  description: string;
  status: 'resolved' | 'unresolved' | 'pending' | 'unknown';
  shiftLabel?: string;
  language?: 'en' | 'zh' | 'id' | 'mixed';
}

export class ValidationError extends Error {
  public readonly statusCode: number;
  public readonly details: string[];

  constructor(message: string, details: string[] = [], statusCode = 400) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = statusCode;
    this.details = details;
  }
}
