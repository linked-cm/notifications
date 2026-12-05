/** Constructed on the backend from authenticated request/automation context. */
export interface RuntimeScope {
  organizationId: string;
  applicationId: string;
  environmentId: string;
  branchId?: string;
}
export interface RuntimeContext extends RuntimeScope { actorId: string }
export interface Page<T> { items: T[]; nextCursor?: string }
