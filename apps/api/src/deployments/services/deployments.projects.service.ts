import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import type { Prisma } from '@repo/database';
import { paginateArray, type PaginationQuery } from '@repo/database/pagination';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';
import { hydrateDeploymentCatalogs } from '../deployment-catalogs';
import { DeploymentProjectAggregate, DeploymentProjectRecord } from '../deployment-project.record';
import { DeploymentPresenter } from '../deployment.presenter';
import { DeploymentRecord } from '../deployment.record';

@Injectable()
export class DeploymentsProjectsService {
  constructor(
    @Logger(DeploymentsProjectsService.name) private readonly logger: LoggerService,
    private readonly contextService: ContextService,
  ) {}

  private async mapProjects(projects: DeploymentProjectAggregate[]) {
    const kept = projects.map((project) => ({
      project,
      deployments: project.deployments.filter((deployment) => {
        if (!deployment.server?.device) {
          this.logger.warn(
            `Skipping deployment ${deployment.id} (serverId ${deployment.serverId}): server/device is missing`,
          );
          return false;
        }
        return true;
      }),
    }));
    const catalogs = await hydrateDeploymentCatalogs(
      kept.flatMap(({ deployments }) => deployments),
      this.logger,
    );
    return kept.map(({ project, deployments }) => ({
      ...project,
      deployments: deployments.map((deployment) =>
        DeploymentPresenter.toResponse(deployment, catalogs.get(deployment.id)),
      ),
    }));
  }

  async createProject({ name, isDefault = false }: { name: string; isDefault?: boolean }) {
    this.contextService.requirePermission('deployment-project', 'create');
    this.logger.log(`Creating deployment project "${name}"`);

    try {
      const aggregate = await this.withDefaultProjectLock(async (tx) => {
        if (isDefault) {
          await this.demoteCurrentDefault(tx);
        }
        return DeploymentProjectRecord.createForCaller({ name: name.trim(), isDefault }, tx);
      });

      this.logger.log(`Successfully created deployment project ${aggregate.id}`);
      return (await this.mapProjects([aggregate]))[0];
    } catch (error) {
      this.logger.error(`Failed to create deployment project: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  async getProjectsForOrganization(query: PaginationQuery) {
    this.logger.log(`Fetching deployment projects`);
    try {
      const projects = await DeploymentProjectRecord.findActiveAggregates();
      this.logger.log(`Found ${projects.length} deployment projects`);
      const responses = await this.mapProjects(projects);
      return paginateArray(responses, query, {
        searchableFields: [],
        sortableFields: { name: 'name', createdAt: 'createdAt' },
        defaultSort: [{ field: 'createdAt', direction: 'asc' }],
      });
    } catch (error) {
      this.logger.error(`Failed to fetch deployment projects: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  async getProjectById({ projectId }: { projectId: string }) {
    this.logger.log(`Fetching deployment project ${projectId}`);

    try {
      const project = await DeploymentProjectRecord.findActiveAggregateById(projectId);

      if (!project) {
        throw new NotFoundException(`Project ${projectId} not found`);
      }

      return (await this.mapProjects([project]))[0];
    } catch (error) {
      this.logger.error(`Failed to fetch deployment project: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  async updateProject({ projectId, data }: { projectId: string; data: { name?: string; isDefault?: boolean } }) {
    this.contextService.requirePermission('deployment-project', 'update');
    this.logger.log(`Updating deployment project ${projectId}`);

    try {
      const aggregate = await this.withDefaultProjectLock(async (tx) => {
        const record = await DeploymentProjectRecord.findActiveById(projectId, tx);
        if (!record) {
          throw new NotFoundException(`Project ${projectId} not found`);
        }

        if (data.isDefault === true && !record.data.isDefault) {
          await this.demoteCurrentDefault(tx, { exceptId: record.data.id });
          record.setAsDefault();
        } else if (data.isDefault === false && record.data.isDefault) {
          throw new BadRequestException('Cannot unset default project. Set another project as default instead.');
        }

        if (data.name !== undefined) {
          record.rename(data.name);
        }

        await record.save({ tx });

        const updated = await DeploymentProjectRecord.findActiveAggregateById(record.data.id, tx);
        if (!updated) {
          throw new NotFoundException(`Project ${projectId} not found`);
        }
        return updated;
      });

      this.logger.log(`Successfully updated deployment project ${projectId}`);
      return (await this.mapProjects([aggregate]))[0];
    } catch (error) {
      this.logger.error(`Failed to update deployment project: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  async deleteProject({ projectId }: { projectId: string }) {
    this.contextService.requirePermission('deployment-project', 'delete');
    this.logger.log(`Deleting deployment project ${projectId}`);

    try {
      const aggregate = await this.withDefaultProjectLock(async (tx) => {
        const project = await DeploymentProjectRecord.findActiveAggregateById(projectId, tx);
        if (!project) {
          throw new NotFoundException(`Project ${projectId} not found`);
        }

        if (project.isDefault) {
          throw new BadRequestException('Default project cannot be deleted. Set another project as default first.');
        }

        if (project.deployments.length > 0) {
          throw new BadRequestException('Project has deployments and cannot be deleted');
        }

        const allProjects = await DeploymentProjectRecord.findActiveAggregates(tx);

        if (allProjects.length === 1) {
          throw new BadRequestException('Cannot delete the last project');
        }

        const record = DeploymentProjectRecord.fromRow(project) as DeploymentProjectRecord;
        record.softDelete();
        await record.save({ tx });
        return project;
      });

      this.logger.log(`Successfully deleted deployment project ${projectId}`);
      return (await this.mapProjects([{ ...aggregate, deployments: [] }]))[0];
    } catch (error) {
      this.logger.error(`Failed to delete deployment project: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  async addDeploymentToProject({ projectId, deploymentId }: { projectId: string; deploymentId: string }) {
    this.contextService.requirePermission('deployment-project', 'update');
    this.logger.log(`Adding deployment ${deploymentId} to project ${projectId}`);

    try {
      const record = await DeploymentProjectRecord.findActiveById(projectId);

      if (!record) {
        throw new NotFoundException(`Project ${projectId} not found`);
      }

      const deployment = await DeploymentRecord.findActiveAggregateById(deploymentId);

      if (!deployment) {
        throw new NotFoundException(`Deployment ${deploymentId} not found`);
      }

      const updated = await record.addDeployment(deployment.id);
      this.logger.log(`Successfully added deployment to project ${projectId}`);
      return (await this.mapProjects([updated]))[0];
    } catch (error) {
      this.logger.error(`Failed to add deployments to project: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  async moveDeploymentsToProject({
    targetProjectId,
    sourceProjectId,
    deploymentIds,
  }: {
    targetProjectId: string;
    sourceProjectId: string;
    deploymentIds: string[];
  }) {
    this.contextService.requirePermission('deployment-project', 'update');
    this.logger.log(`Moving ${deploymentIds.length} deployments from project ${sourceProjectId} to ${targetProjectId}`);

    try {
      const [target, source] = await Promise.all([
        DeploymentProjectRecord.findActiveById(targetProjectId),
        DeploymentProjectRecord.findActiveById(sourceProjectId),
      ]);
      if (!target) {
        throw new NotFoundException(`Project ${targetProjectId} not found`);
      }
      if (!source) {
        throw new NotFoundException(`Project ${sourceProjectId} not found`);
      }

      const updatedProjects = await DeploymentProjectRecord.moveDeployments({
        targetProjectId,
        sourceProjectId,
        deploymentIds,
      });

      this.logger.log(
        `Successfully moved ${deploymentIds.length} deployments from project ${sourceProjectId} to ${targetProjectId}`,
      );
      const responses = await this.mapProjects(updatedProjects);
      return paginateArray(responses, {}, { searchableFields: [] });
    } catch (error) {
      this.logger.error(`Failed to move deployments between projects: ${getErrorMessage(error)}`);
      throw error;
    }
  }

  // The default flag moves in two writes and a delete reads it first, so an overlap could make a project the default and delete it.
  private withDefaultProjectLock<T>(action: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    const organizationId = this.contextService.organizationId;
    return ActiveRecordRegistry.transaction(async (tx) => {
      await DeploymentProjectRecord.lockDefaultProject(tx, organizationId);
      return action(tx);
    });
  }

  private async demoteCurrentDefault(tx: Prisma.TransactionClient, { exceptId }: { exceptId?: string } = {}) {
    const currentDefault = await DeploymentProjectRecord.findActiveDefault(tx);
    if (!currentDefault) return;
    if (exceptId && currentDefault.id === exceptId) return;

    const currentRecord = DeploymentProjectRecord.fromRow(currentDefault) as DeploymentProjectRecord;
    currentRecord.unsetDefault();
    await currentRecord.save({ tx });
  }
}
