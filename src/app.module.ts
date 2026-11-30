import { join } from 'path';
import { Module } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { GraphQLModule } from '@nestjs/graphql';
import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { TerminusModule } from '@nestjs/terminus';
import { PrometheusModule } from '@willsoto/nestjs-prometheus';
import GraphQLJSON, { GraphQLJSONObject } from 'graphql-type-json';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AppHealthIndicator } from './app.health';
import { AppResolver } from './app.resolver';
import { DatabaseModule } from './database/database.module';
import { EventsModule } from './events/events.module';
import { QueryBooleansPipe } from './query-booleans.pipe';

@Module({
  imports: [
    TerminusModule,
    PrometheusModule.register(),
    GraphQLModule.forRoot<ApolloDriverConfig>({
      driver: ApolloDriver,
      typePaths: ['./**/*.graphql'],
      ...(process.env.NODE_ENV === 'development' && {
        definitions: {
          path: join(process.cwd(), 'src/schema/index.ts'),
          outputAs: 'class',
        },
      }),
      resolvers: {
        JSON: GraphQLJSON,
        JSONObject: GraphQLJSONObject,
      },
      // as before with apollo-server 3's `debug: true` and GraphQL Playground
      includeStacktraceInErrorResponses: true,
      graphiql: true,
    }),
    DatabaseModule.register(),
    EventsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    AppHealthIndicator,
    AppResolver,
    { provide: APP_PIPE, useClass: QueryBooleansPipe },
  ],
})
export class AppModule {}
