import { Injectable } from '@nestjs/common';
import type {
  CircuitTermination,
  CircuitTerminationListQuery,
  CircuitTerminationListResponse,
  CircuitTerminationWithCircuit,
} from '@repo/api-client';
import { CableTerminationType } from '@repo/database';
import { ConnectedEndpointService } from 'src/dcim/connected-endpoint/connected-endpoint.service';
import { CircuitTerminationPresenter } from './circuit-termination.presenter';
import {
  CircuitTerminationRecord,
  CreateCircuitTerminationInput,
  UpdateCircuitTerminationInput,
} from './circuit-termination.record';

@Injectable()
export class CircuitTerminationService {
  constructor(private readonly connectedEndpoints: ConnectedEndpointService) {}

  async list(query: CircuitTerminationListQuery): Promise<CircuitTerminationListResponse> {
    const page = await CircuitTerminationRecord.listPaginated(query);
    const connectionOf = await this.connectedEndpoints.forPorts(
      CableTerminationType.CIRCUIT_TERMINATION,
      page.data.map((row) => row.id),
    );
    return {
      ...page,
      data: page.data.map((row) => CircuitTerminationPresenter.toResponseWithCircuit(row, connectionOf(row.id))),
    };
  }

  async findById(id: string): Promise<CircuitTerminationWithCircuit> {
    const row = await CircuitTerminationRecord.findWithCircuitOrThrow(id);
    const connection = await this.connectedEndpoints.forPort(CableTerminationType.CIRCUIT_TERMINATION, id);
    return CircuitTerminationPresenter.toResponseWithCircuit(row, connection);
  }

  async create(circuitId: string, input: CreateCircuitTerminationInput): Promise<CircuitTermination> {
    return this.present(await CircuitTerminationRecord.createInCircuit(circuitId, input));
  }

  async update(circuitId: string, id: string, input: UpdateCircuitTerminationInput): Promise<CircuitTermination> {
    return this.present(await CircuitTerminationRecord.updateInCircuit(circuitId, id, input));
  }

  private async present(record: CircuitTerminationRecord): Promise<CircuitTermination> {
    const connection = await this.connectedEndpoints.forPort(CableTerminationType.CIRCUIT_TERMINATION, record.data.id);
    return CircuitTerminationPresenter.toResponse(record.data, connection);
  }

  async delete(circuitId: string, id: string): Promise<void> {
    await CircuitTerminationRecord.deleteInCircuit(circuitId, id);
  }
}
