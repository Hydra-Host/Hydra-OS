import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ActiveRecordRegistry, PermissionContextRequiredError } from '@repo/active-record';
import { hydrateCustomizationCatalogs } from '@repo/layers';
import { ContextService } from 'src/common/context/context.service';
import { LoggerService } from 'src/logger/logger.service';
import {
  mockDeployment,
  mockDeploymentProject,
  mockDevice,
  mockProjectWithDeployments,
  mockSupplyOrganization,
} from 'src/prisma/fixtures';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance, type Mocked } from 'vitest';
import { DeploymentProjectRecord } from '../deployment-project.record';
import { DeploymentRecord } from '../deployment.record';
import { DeploymentsProjectsService } from '../services/deployments.projects.service';
import { DeploymentAggregate } from '../types/deployments.types';
import { createMockDeploymentAggregate } from './fixtures';

vi.mock('@repo/layers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@repo/layers')>()),
  hydrateCustomizationCatalogs: vi.fn(async () => undefined),
}));

const TX = { $executeRaw: vi.fn() };
const registryClient = {
  deployment: {},
  deploymentProject: {},
  $transaction: (fn: (tx: typeof TX) => unknown) => fn(TX),
};

const saveSpies = new WeakMap<object, MockInstance>();
function buildRecord(overrides: Partial<typeof mockDeploymentProject> = {}) {
  const record = DeploymentProjectRecord.fromRow({
    ...mockDeploymentProject,
    ...overrides,
  }) as DeploymentProjectRecord;
  saveSpies.set(record, vi.spyOn(record, 'save').mockResolvedValue(record));
  return record;
}

describe('DeploymentsProjectsService', () => {
  let service: DeploymentsProjectsService;
  let mockLogger: Mocked<LoggerService>;
  const mockContext = { requirePermission: vi.fn(), organizationId: mockSupplyOrganization.id };

  beforeEach(async () => {
    ActiveRecordRegistry.configureForTest(registryClient, () => ({
      organizationId: mockSupplyOrganization.id,
      permissions: new Set<string>(['deployment-project:read']),
    }));

    mockLogger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as Mocked<LoggerService>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeploymentsProjectsService,
        {
          provide: 'LoggerServiceDeploymentsProjectsService',
          useValue: mockLogger,
        },
        { provide: ContextService, useValue: mockContext },
      ],
    }).compile();

    service = module.get<DeploymentsProjectsService>(DeploymentsProjectsService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('createProject', () => {
    const createProjectDto = { name: 'New Project' };

    it('throws PermissionContextRequiredError when no request context is bound', async () => {
      ActiveRecordRegistry.configureForTest(registryClient, null);
      const createSpy = vi.spyOn(DeploymentProjectRecord, 'createForCaller');

      await expect(service.createProject({ name: 'X', isDefault: true })).rejects.toThrow(
        PermissionContextRequiredError,
      );

      expect(createSpy).not.toHaveBeenCalled();
    });

    it('creates a project via the record (auto-scoped to caller org)', async () => {
      const createForCallerSpy = vi
        .spyOn(DeploymentProjectRecord, 'createForCaller')
        .mockResolvedValue(mockProjectWithDeployments);

      const result = await service.createProject(createProjectDto);

      expect(createForCallerSpy).toHaveBeenCalledWith({ name: 'New Project', isDefault: false }, TX);
      expect(mockContext.requirePermission).toHaveBeenCalledWith('deployment-project', 'create');
      expect(result.id).toBe(mockDeploymentProject.id);
    });

    it('trims project name before creating', async () => {
      const createForCallerSpy = vi
        .spyOn(DeploymentProjectRecord, 'createForCaller')
        .mockResolvedValue(mockProjectWithDeployments);

      await service.createProject({ ...createProjectDto, name: '  New Project  ' });

      expect(createForCallerSpy).toHaveBeenCalledWith({ name: 'New Project', isDefault: false }, TX);
    });

    it('rethrows the original error on failure', async () => {
      vi.spyOn(DeploymentProjectRecord, 'createForCaller').mockRejectedValue(new Error('Database error'));

      await expect(service.createProject(createProjectDto)).rejects.toThrow('Database error');
      expect(mockLogger.error).toHaveBeenCalled();
    });

    it('demotes the existing default when isDefault is true', async () => {
      const existingDefault = { ...mockProjectWithDeployments, isDefault: true };
      const existingDefaultRecord = buildRecord({ isDefault: true });

      vi.spyOn(DeploymentProjectRecord, 'findActiveDefault').mockResolvedValue(existingDefault);
      vi.spyOn(DeploymentProjectRecord, 'fromRow').mockReturnValueOnce(existingDefaultRecord);
      vi.spyOn(DeploymentProjectRecord, 'createForCaller').mockResolvedValue({
        ...mockProjectWithDeployments,
        isDefault: true,
      });

      const result = await service.createProject({ ...createProjectDto, isDefault: true });

      expect(existingDefaultRecord.data.isDefault).toBe(false);
      expect(saveSpies.get(existingDefaultRecord)).toHaveBeenCalled();
      expect(result.isDefault).toBe(true);
    });
  });

  describe('getProjectsForOrganization', () => {
    it('returns auto-scoped projects with formatted deployments', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregates').mockResolvedValue([mockProjectWithDeployments]);

      const result = await service.getProjectsForOrganization({});

      expect(result.data).toHaveLength(1);
      expect(result.data[0]).toHaveProperty('id', mockDeploymentProject.id);
      expect(result.data[0]).toHaveProperty('deployments', []);
    });

    it('hydrates catalogs once across every project and gives each deployment its own catalog', async () => {
      const catalogFor = (id: string) => ({
        bases: [{ id, slug: id, name: id, family: 'base' }],
        componentsByBase: {},
      });
      const projectWith = (id: string, deployments: DeploymentAggregate[]) => ({
        ...mockDeploymentProject,
        id,
        deployments,
      });
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregates').mockResolvedValue([
        projectWith('project-a', [createMockDeploymentAggregate({ id: 'dep-a' })]),
        projectWith('project-b', [createMockDeploymentAggregate({ id: 'dep-b' })]),
      ]);
      vi.mocked(hydrateCustomizationCatalogs).mockClear();
      vi.mocked(hydrateCustomizationCatalogs).mockImplementationOnce(async (devices) => {
        devices.forEach((d, i) => {
          d.customizationCatalog = catalogFor(i === 0 ? 'cat-a' : 'cat-b');
        });
      });

      const result = await service.getProjectsForOrganization({});

      expect(hydrateCustomizationCatalogs).toHaveBeenCalledTimes(1);
      expect(vi.mocked(hydrateCustomizationCatalogs).mock.calls[0][0]).toHaveLength(2);
      expect(vi.mocked(hydrateCustomizationCatalogs).mock.calls[0][1]).toMatchObject({ failSoftZoneResolution: true });
      expect(result.data.map((p) => p.deployments.map((d) => d.availableBaseLayers))).toEqual([
        [catalogFor('cat-a').bases],
        [catalogFor('cat-b').bases],
      ]);
    });

    it('still lists projects with empty catalogs when catalog hydration throws', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregates').mockResolvedValue([
        { ...mockDeploymentProject, deployments: [createMockDeploymentAggregate({ id: 'dep-a' })] },
      ]);
      vi.mocked(hydrateCustomizationCatalogs).mockRejectedValueOnce(new Error('layer table unavailable'));

      const result = await service.getProjectsForOrganization({});

      expect(result.data[0].deployments.map((d) => [d.id, d.availableBaseLayers])).toEqual([['dep-a', []]]);
      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('layer table unavailable'));
    });

    it('skips deployments whose server/device is missing before hydrating catalogs', async () => {
      const orphan = Object.assign(createMockDeploymentAggregate({ id: 'dep-orphan' }), { server: null });
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregates').mockResolvedValue([
        { ...mockDeploymentProject, deployments: [createMockDeploymentAggregate({ id: 'dep-a' }), orphan] },
      ]);
      vi.mocked(hydrateCustomizationCatalogs).mockClear();

      const result = await service.getProjectsForOrganization({});

      expect(result.data[0].deployments.map((d) => d.id)).toEqual(['dep-a']);
      expect(vi.mocked(hydrateCustomizationCatalogs).mock.calls[0][0]).toHaveLength(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('dep-orphan'));
    });

    it('handles empty results', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregates').mockResolvedValue([]);

      const result = await service.getProjectsForOrganization({});

      expect(result.data).toEqual([]);
    });

    it('rethrows record errors', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregates').mockRejectedValue(new Error('Database error'));

      await expect(service.getProjectsForOrganization({})).rejects.toThrow('Database error');
    });

    describe('sorting', () => {
      const projectRow = (id: string, name: string, createdAt: string) => ({
        ...mockDeploymentProject,
        id,
        name,
        createdAt: new Date(createdAt),
        deployments: [],
      });
      const oldestFirst = [
        projectRow('project-zzz', 'chaos-s4-zzz', '2026-01-01T00:00:00Z'),
        projectRow('project-aaa', 'chaos-s4-aaa', '2026-02-01T00:00:00Z'),
      ];

      it('orders projects by name in the requested direction', async () => {
        vi.spyOn(DeploymentProjectRecord, 'findActiveAggregates').mockResolvedValue(oldestFirst);

        const asc = await service.getProjectsForOrganization({ sort: 'name:asc' });
        const desc = await service.getProjectsForOrganization({ sort: 'name:desc' });

        expect(asc.data.map((p) => p.name)).toEqual(['chaos-s4-aaa', 'chaos-s4-zzz']);
        expect(desc.data.map((p) => p.name)).toEqual(['chaos-s4-zzz', 'chaos-s4-aaa']);
      });

      it('keeps projects oldest first without a sort and for an unknown sort field', async () => {
        vi.spyOn(DeploymentProjectRecord, 'findActiveAggregates').mockResolvedValue([oldestFirst[1], oldestFirst[0]]);

        const unsorted = await service.getProjectsForOrganization({});
        const unknown = await service.getProjectsForOrganization({ sort: 'isDefault:desc' });

        expect(unsorted.data.map((p) => p.id)).toEqual(['project-zzz', 'project-aaa']);
        expect(unknown.data.map((p) => p.id)).toEqual(['project-zzz', 'project-aaa']);
      });
    });
  });

  describe('getProjectById', () => {
    const getProjectDto = { projectId: mockDeploymentProject.id };

    it('returns the aggregate by id (auto-scoped)', async () => {
      const findSpy = vi
        .spyOn(DeploymentProjectRecord, 'findActiveAggregateById')
        .mockResolvedValue(mockProjectWithDeployments);

      const result = await service.getProjectById(getProjectDto);

      expect(findSpy).toHaveBeenCalledWith(mockDeploymentProject.id);
      expect(result.id).toBe(mockDeploymentProject.id);
    });

    it('throws NotFoundException when missing', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregateById').mockResolvedValue(null);

      await expect(service.getProjectById(getProjectDto)).rejects.toThrow(NotFoundException);
    });
  });

  describe('updateProject', () => {
    const updateProjectDto = {
      projectId: mockDeploymentProject.id,
      data: { name: 'Updated Project' },
    };

    it('throws PermissionContextRequiredError when no request context is bound', async () => {
      ActiveRecordRegistry.configureForTest(registryClient, null);

      await expect(service.updateProject(updateProjectDto)).rejects.toThrow(PermissionContextRequiredError);
    });

    it('renames the project via the record', async () => {
      const record = buildRecord();
      vi.spyOn(DeploymentProjectRecord, 'findActiveById').mockResolvedValue(record);
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockProjectWithDeployments,
        name: 'Updated Project',
      });

      const result = await service.updateProject(updateProjectDto);

      expect(record.data.name).toBe('Updated Project');
      expect(saveSpies.get(record)).toHaveBeenCalled();
      expect(result.name).toBe('Updated Project');
    });

    it('promotes to default and demotes the existing default', async () => {
      const record = buildRecord({ isDefault: false });
      const existingDefault = { ...mockProjectWithDeployments, id: 'existing-default', isDefault: true };
      const existingDefaultRecord = buildRecord({ id: 'existing-default', isDefault: true });

      vi.spyOn(DeploymentProjectRecord, 'findActiveById').mockResolvedValue(record);
      vi.spyOn(DeploymentProjectRecord, 'findActiveDefault').mockResolvedValue(existingDefault);
      vi.spyOn(DeploymentProjectRecord, 'fromRow').mockReturnValueOnce(existingDefaultRecord);
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockProjectWithDeployments,
        isDefault: true,
      });

      const originalName = record.data.name;

      const result = await service.updateProject({ ...updateProjectDto, data: { isDefault: true } });

      expect(record.data.name).toBe(originalName);
      expect(existingDefaultRecord.data.isDefault).toBe(false);
      expect(saveSpies.get(existingDefaultRecord)).toHaveBeenCalledWith({ tx: TX });
      expect(record.data.isDefault).toBe(true);
      expect(saveSpies.get(record)).toHaveBeenCalledWith({ tx: TX });
      expect(result.isDefault).toBe(true);
    });

    it('rejects unsetting the default', async () => {
      const record = buildRecord({ isDefault: true });
      vi.spyOn(DeploymentProjectRecord, 'findActiveById').mockResolvedValue(record);

      await expect(service.updateProject({ ...updateProjectDto, data: { isDefault: false } })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws NotFoundException when the project is missing', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findActiveById').mockResolvedValue(null);

      await expect(service.updateProject(updateProjectDto)).rejects.toThrow(NotFoundException);
    });
  });

  describe('deleteProject', () => {
    const deleteProjectDto = { projectId: mockDeploymentProject.id };

    it('soft-deletes a non-default project with no deployments', async () => {
      const aggregate = { ...mockProjectWithDeployments, isDefault: false, deployments: [] };
      const record = buildRecord({ isDefault: false });

      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregates').mockResolvedValue([
        aggregate,
        { ...mockProjectWithDeployments, id: 'other-project' },
      ]);
      vi.spyOn(DeploymentProjectRecord, 'fromRow').mockReturnValueOnce(record);

      await service.deleteProject(deleteProjectDto);

      expect(record.data.deletedAt).toBeInstanceOf(Date);
      expect(saveSpies.get(record)).toHaveBeenCalled();
    });

    it('rejects deleting a project that still has deployments', async () => {
      const aggregate = {
        ...mockProjectWithDeployments,
        deployments: [{ id: mockDeployment.id } as any],
      };
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);

      await expect(service.deleteProject(deleteProjectDto)).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException when missing', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregateById').mockResolvedValue(null);

      await expect(service.deleteProject(deleteProjectDto)).rejects.toThrow(NotFoundException);
    });

    it('rejects deleting the default project', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockProjectWithDeployments,
        isDefault: true,
        deployments: [],
      });

      await expect(service.deleteProject(deleteProjectDto)).rejects.toThrow(/Default project cannot be deleted/);
    });

    it('rejects deleting the last project', async () => {
      const aggregate = { ...mockProjectWithDeployments, isDefault: false, deployments: [] };
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregates').mockResolvedValue([aggregate]);

      await expect(service.deleteProject(deleteProjectDto)).rejects.toThrow(/Cannot delete the last project/);
    });
  });

  describe('addDeploymentToProject', () => {
    const addDeploymentDto = {
      projectId: mockDeploymentProject.id,
      deploymentId: mockDeployment.id,
    };

    const mockDeploymentForAdd = {
      id: mockDeployment.id,
      customerId: mockSupplyOrganization.id,
      deviceId: mockDevice.id,
    };

    it('adds the deployment via the record', async () => {
      const record = buildRecord();
      const addSpy = vi.spyOn(record, 'addDeployment').mockResolvedValue(mockProjectWithDeployments);
      vi.spyOn(DeploymentProjectRecord, 'findActiveById').mockResolvedValue(record);
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(mockDeploymentForAdd as any);

      const result = await service.addDeploymentToProject(addDeploymentDto);

      expect(addSpy).toHaveBeenCalledWith(mockDeployment.id);
      expect(result.id).toBe(mockDeploymentProject.id);
    });

    it('throws NotFoundException when project missing', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findActiveById').mockResolvedValue(null);

      await expect(service.addDeploymentToProject(addDeploymentDto)).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when deployment missing (or cross-tenant)', async () => {
      const record = buildRecord();
      vi.spyOn(DeploymentProjectRecord, 'findActiveById').mockResolvedValue(record);
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(null);

      await expect(service.addDeploymentToProject(addDeploymentDto)).rejects.toThrow(NotFoundException);
    });
  });

  describe('moveDeploymentsToProject', () => {
    const moveDto = {
      targetProjectId: 'project-456',
      sourceProjectId: mockDeploymentProject.id,
      deploymentIds: ['deployment-1', 'deployment-2'],
    };

    it('moves deployments via the record (after both projects verified)', async () => {
      const targetRecord = buildRecord({ id: 'project-456' });
      const sourceRecord = buildRecord();

      vi.spyOn(DeploymentProjectRecord, 'findActiveById')
        .mockResolvedValueOnce(targetRecord)
        .mockResolvedValueOnce(sourceRecord);
      const moveSpy = vi
        .spyOn(DeploymentProjectRecord, 'moveDeployments')
        .mockResolvedValue([mockProjectWithDeployments, mockProjectWithDeployments]);

      const result = await service.moveDeploymentsToProject(moveDto);

      expect(moveSpy).toHaveBeenCalledWith({
        targetProjectId: 'project-456',
        sourceProjectId: mockDeploymentProject.id,
        deploymentIds: ['deployment-1', 'deployment-2'],
      });
      expect(result.data).toHaveLength(2);
    });

    it('rejects when the target project is missing', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findActiveById')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(buildRecord());

      await expect(service.moveDeploymentsToProject(moveDto)).rejects.toThrow(NotFoundException);
    });

    it('rethrows record errors', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findActiveById')
        .mockResolvedValueOnce(buildRecord({ id: 'project-456' }))
        .mockResolvedValueOnce(buildRecord());
      vi.spyOn(DeploymentProjectRecord, 'moveDeployments').mockRejectedValue(new Error('Database error'));

      await expect(service.moveDeploymentsToProject(moveDto)).rejects.toThrow('Database error');
    });
  });

  describe('default project lock', () => {
    const lockKey = `deployment_project_default:${mockSupplyOrganization.id}`;
    const firstCall = (spy: MockInstance) => spy.mock.invocationCallOrder[0];

    beforeEach(() => {
      TX.$executeRaw.mockClear();
    });

    it('locks the organization before a create writes', async () => {
      const createSpy = vi
        .spyOn(DeploymentProjectRecord, 'createForCaller')
        .mockResolvedValue({ ...mockDeploymentProject, deployments: [] });

      await service.createProject({ name: 'New Project' });

      expect(TX.$executeRaw.mock.calls.map((call) => call[1])).toEqual([lockKey]);
      expect(firstCall(TX.$executeRaw)).toBeLessThan(firstCall(createSpy));
    });

    it('locks the organization before an update reads the project', async () => {
      const record = buildRecord();
      const readSpy = vi.spyOn(DeploymentProjectRecord, 'findActiveById').mockResolvedValue(record);
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockDeploymentProject,
        deployments: [],
      });

      await service.updateProject({ projectId: mockDeploymentProject.id, data: { name: 'Renamed' } });

      expect(TX.$executeRaw.mock.calls.map((call) => call[1])).toEqual([lockKey]);
      expect(firstCall(TX.$executeRaw)).toBeLessThan(firstCall(readSpy));
      expect(readSpy).toHaveBeenCalledWith(mockDeploymentProject.id, TX);
      expect(saveSpies.get(record)).toHaveBeenCalledWith({ tx: TX });
    });

    it('locks the organization before a delete reads the default flag', async () => {
      const aggregate = { ...mockProjectWithDeployments, isDefault: false, deployments: [] };
      const record = buildRecord({ isDefault: false });
      const readSpy = vi.spyOn(DeploymentProjectRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      vi.spyOn(DeploymentProjectRecord, 'findActiveAggregates').mockResolvedValue([
        aggregate,
        { ...mockProjectWithDeployments, id: 'other-project' },
      ]);
      vi.spyOn(DeploymentProjectRecord, 'fromRow').mockReturnValueOnce(record);

      await service.deleteProject({ projectId: mockDeploymentProject.id });

      expect(TX.$executeRaw.mock.calls.map((call) => call[1])).toEqual([lockKey]);
      expect(firstCall(TX.$executeRaw)).toBeLessThan(firstCall(readSpy));
      expect(saveSpies.get(record)).toHaveBeenCalledWith({ tx: TX });
    });
  });
});
