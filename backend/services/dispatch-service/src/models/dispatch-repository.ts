export type {
  AcknowledgeAssignmentInput,
  AcknowledgeAssignmentResult,
  AssignmentRecord,
  AttemptWithAssignmentRecord,
  DispatchAttemptRecord,
  DispatchIncidentRecord,
  DispatchOutboxEventRecord,
  DispatchPrismaClient,
  DispatchPrismaTx,
  DispatchRepository,
  DispatchResponderRecord,
  GetActiveAssignmentQuery,
  ReserveUnitAndCreateAttemptInput,
  ReserveUnitAndCreateAttemptResult,
} from './dispatch-repository-types.js';
export { InMemoryDispatchRepository } from './in-memory-dispatch-repository.js';
export { PrismaDispatchRepository } from './prisma-dispatch-repository.js';
