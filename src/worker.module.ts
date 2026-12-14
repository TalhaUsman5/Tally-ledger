import { Module } from '@nestjs/common';
import { CoreModule } from './core.module.js';
import { WorkModule } from './work.module.js';

/** The worker process: background jobs only, no HTTP API, guards or controllers. */
@Module({ imports: [CoreModule, WorkModule] })
export class WorkerModule {}
