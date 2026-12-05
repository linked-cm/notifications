import type {DeliveryIdentity} from './dispatch.js';

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`Delivery ${field} must be a record`);
  }
  return value as Record<string, unknown>;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`Delivery ${field} must be a nonempty opaque identifier`);
  }
  return value;
}

/**
 * Stable, unambiguous business identity. Uses opaque IDs only, never raw destinations.
 * The caller supplies a domain eventId; sourceRevision intentionally does not enter
 * this key, so an unrelated projection change cannot replay an accepted notice.
 * This encoder does not authenticate a caller or establish dispatch permission.
 */
export function deliveryKey(identity: DeliveryIdentity): string {
  const input = record(identity, 'identity');
  const scope = record(input.scope, 'scope');
  const source = record(input.source, 'source');
  const branch = scope.branchId;
  const destination = input.destinationId;
  return JSON.stringify([
    'linked-notification/v1',
    identifier(scope.organizationId, 'organizationId'),
    identifier(scope.applicationId, 'applicationId'),
    identifier(scope.environmentId, 'environmentId'),
    branch === undefined ? null : identifier(branch, 'branchId'),
    identifier(source.kind, 'source.kind'),
    identifier(source.id, 'source.id'),
    identifier(input.eventId, 'eventId'),
    identifier(input.recipientId, 'recipientId'),
    identifier(input.channel, 'channel'),
    destination === undefined ? null : identifier(destination, 'destinationId'),
  ]);
}
