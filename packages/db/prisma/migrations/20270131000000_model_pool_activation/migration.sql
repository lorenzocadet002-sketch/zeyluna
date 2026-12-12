-- Explicit pool activation on a model role choice. Additive and nullable:
-- existing choices keep their pinned connection, and the previous release
-- ignores both columns. A pool only rotates connections the member grouped
-- under the same pool key; nothing is pooled automatically.
ALTER TABLE "space_model_role_choices" ADD COLUMN "poolKey" TEXT;
ALTER TABLE "space_model_role_choices" ADD COLUMN "poolStrategy" TEXT;
ALTER TABLE "user_model_role_choices" ADD COLUMN "poolKey" TEXT;
ALTER TABLE "user_model_role_choices" ADD COLUMN "poolStrategy" TEXT;
