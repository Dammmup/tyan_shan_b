import { Injectable, Module, OnModuleInit } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { migrate } from './migrations';

/** Brings an older database up to date before the server takes requests. */
@Injectable()
export class MigrationsService implements OnModuleInit {
  constructor(@InjectConnection() private readonly db: Connection) {}

  async onModuleInit(): Promise<void> {
    await migrate(this.db);
  }
}

@Module({ providers: [MigrationsService] })
export class MigrationsModule {}
