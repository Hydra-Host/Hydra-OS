import {
  deploymentProjectNameInputSchema,
  isUnchangedPlainText,
  type DeploymentProject,
  type UpdateDeploymentProjectRequest,
} from '@repo/api-client';
import { z } from 'zod';

export function editProjectFormSchemaFor(storedName: string | null = null) {
  return z.object({
    name: deploymentProjectNameInputSchema(storedName),
    isDefault: z.boolean(),
  });
}

export type EditProjectFormData = z.infer<ReturnType<typeof editProjectFormSchemaFor>>;

/** Update body; the name is only sent when it differs from the stored one, so a legacy name is never resent. */
export function editProjectRequestBody(
  data: EditProjectFormData,
  stored: Pick<DeploymentProject, 'name'>,
): UpdateDeploymentProjectRequest {
  return isUnchangedPlainText(stored.name)(data.name)
    ? { isDefault: data.isDefault }
    : { name: data.name, isDefault: data.isDefault };
}
