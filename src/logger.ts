export interface LogFields {
  event: string;
  hotelId?: string;
  morningDate?: string;
  timezone?: string;
  cutoffIso?: string;
  status?: number;
  durationMs?: number;
  [key: string]: unknown;
}

function emit(level: 'info' | 'warn' | 'error', fields: LogFields): void {
  const payload = {
    level,
    ts: new Date().toISOString(),
    service: 'vouch-night-handover',
    ...fields,
  };
  const line = JSON.stringify(payload);
  if (level === 'error') {
    process.stderr.write(line + '\n');
  } else {
    process.stdout.write(line + '\n');
  }
}

export const logger = {
  info: (fields: LogFields) => emit('info', fields),
  warn: (fields: LogFields) => emit('warn', fields),
  error: (fields: LogFields) => emit('error', fields),
};
