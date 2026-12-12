import type {
  ModelCredentialGovernance,
  ModelCredentialGovernanceUpdate,
  ModelCredentialHealthReset,
  ModelGovernanceView,
  ModelLimitRemove,
  ModelLimitRule,
  ModelLimitScope,
  ModelLimitScopeCreate,
  ModelLimitScopeUpdate,
  ModelLimitSet,
} from "@rakazo/contracts";
import {
  ModelCredentialGovernanceUpdateSchema,
  ModelCredentialHealthResetSchema,
  ModelLimitRemoveSchema,
  ModelLimitScopeCreateSchema,
  ModelLimitScopeUpdateSchema,
  ModelLimitSetSchema,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  createModelLimitScope,
  getModelGovernance,
  removeModelLimit,
  removeModelLimitScope,
  resetModelCredentialHealth,
  setModelLimit,
  updateModelCredentialGovernance,
  updateModelLimitScope,
} from "@rakazo/db";

/**
 * The member-facing governance service: limit scopes, declared limits,
 * explicit pools and connection health, read by the gateway on every
 * attempt. Inputs
 * are parsed against the contracts here as well as at the RPC edge, so every
 * caller gets the same validation — a null limit dimension is not governed
 * locally, a set one is positive, concurrency is at least 1, and a pool is
 * only ever joined explicitly. Answers carry no secret.
 */
interface ModelGovernanceService {
  get(userId: string): Promise<ModelGovernanceView>;
  updateConnection(
    userId: string,
    input: ModelCredentialGovernanceUpdate,
  ): Promise<ModelCredentialGovernance>;
  createScope(userId: string, input: ModelLimitScopeCreate): Promise<ModelLimitScope>;
  updateScope(userId: string, input: ModelLimitScopeUpdate): Promise<ModelLimitScope>;
  removeScope(userId: string, scopeId: string): Promise<void>;
  setLimit(userId: string, input: ModelLimitSet): Promise<ModelLimitRule>;
  removeLimit(userId: string, input: ModelLimitRemove): Promise<void>;
  /** Test/replace recovery for an invalid or cooled-down connection. */
  resetHealth(
    userId: string,
    input: ModelCredentialHealthReset,
  ): Promise<ModelCredentialGovernance>;
}

export function createModelGovernanceService(deps: {
  prisma: PrismaClient;
}): ModelGovernanceService {
  const { prisma } = deps;
  return {
    get: (userId) => getModelGovernance(prisma, userId),
    updateConnection: (userId, input) =>
      updateModelCredentialGovernance(
        prisma,
        userId,
        ModelCredentialGovernanceUpdateSchema.parse(input),
      ),
    createScope: (userId, input) =>
      createModelLimitScope(prisma, userId, ModelLimitScopeCreateSchema.parse(input)),
    updateScope: (userId, input) =>
      updateModelLimitScope(prisma, userId, ModelLimitScopeUpdateSchema.parse(input)),
    removeScope: (userId, scopeId) => removeModelLimitScope(prisma, userId, scopeId),
    setLimit: (userId, input) => setModelLimit(prisma, userId, ModelLimitSetSchema.parse(input)),
    removeLimit: (userId, input) =>
      removeModelLimit(prisma, userId, ModelLimitRemoveSchema.parse(input)),
    resetHealth: (userId, input) =>
      resetModelCredentialHealth(prisma, userId, ModelCredentialHealthResetSchema.parse(input)),
  };
}
