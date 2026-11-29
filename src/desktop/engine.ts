/**
 * Engine utility process entry (bundled as engine.js next to main.js). Forked by Main with
 * `utilityProcess.fork`. Parses and composes World State off the Main thread and hosts the
 * solver port; solver processes are forked by Main on its behalf (see engine/protocol.ts).
 */
import type { ParentPort } from 'electron';
import { createProcessSolverPort } from '../solver/process/host';
import { importWorld } from '../world';
import { createBrokeredSpawn, type PortLike } from './engine/brokered-spawn';
import type { EngineToMain } from './engine/protocol';
import { createPlanningHost } from './engine/planning-host';
import { domainPlanning } from './engine/planning-domain';
import { createEngineService } from './engine/service';

const parent: ParentPort | undefined = process.parentPort;
if (!parent) {
  console.error('engine must run as an Electron utility process');
  process.exit(2);
}

const post = (m: EngineToMain) => parent.postMessage(m);
const broker = createBrokeredSpawn(post);
const solver = createProcessSolverPort({ spawn: broker.spawn });
const service = createEngineService(post, { importWorld, planning: createPlanningHost(domainPlanning), solver, broker });

parent.on('message', (e) => service.handle(e.data, e.ports as unknown as PortLike[]));
post({ t: 'ready', pid: process.pid });
