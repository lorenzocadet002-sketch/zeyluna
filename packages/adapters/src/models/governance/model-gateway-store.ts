import type { PrismaClient } from "@rakazo/db";
import { createModelGatewayReservationStore } from "@rakazo/db";
import type { ModelGatewayService } from "./model-gateway-reservations.js";
import { createModelGatewayService } from "./model-gateway-reservations.js";

/**
 * The gateway service over the shared Postgres counters, as API and worker
 * wire it into the Pi runtime. One service per process is enough: all state
 * lives in Postgres, so API and worker attempts share the same limits.
 */
export function modelGatewayService(prisma: PrismaClient): ModelGatewayService {
  return createModelGatewayService({
    store: createModelGatewayReservationStore(prisma),
  });
}
