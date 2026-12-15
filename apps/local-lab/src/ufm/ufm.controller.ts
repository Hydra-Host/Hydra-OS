import { Controller } from '@nestjs/common';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';

import { LabRoute } from '../common/lab-route';
import { contract } from '../contract';
import { UfmSimService } from './ufm-sim.service';

@Controller()
export class UfmController {
  constructor(private readonly ufm: UfmSimService) {}

  @TsRestHandler(contract.getUfmSim)
  view() {
    return tsRestHandler(contract.getUfmSim, async () => ({ status: 200 as const, body: await this.ufm.view() }));
  }

  @TsRestHandler(contract.addUfmFault)
  @LabRoute({ capability: 'operate' })
  addFault() {
    return tsRestHandler(contract.addUfmFault, ({ body }) => this.ufm.addFault(body));
  }

  @TsRestHandler(contract.clearUfmFaults)
  @LabRoute({ capability: 'operate' })
  clearFaults() {
    return tsRestHandler(contract.clearUfmFaults, () => this.ufm.clearFaults());
  }

  @TsRestHandler(contract.setUfmCreateConflict)
  @LabRoute({ capability: 'operate' })
  setCreateConflict() {
    return tsRestHandler(contract.setUfmCreateConflict, ({ body }) => this.ufm.setCreateConflict(body.mode));
  }
}
