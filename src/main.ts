import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { applyAiModel } from './audit/claude';

async function bootstrap() {
  // .env is loaded by now (ConfigModule.forRoot runs when AppModule is imported).
  applyAiModel();
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const config = app.get(ConfigService);
  // Behind a hosting proxy (Render, etc.): use the client's real IP so per-IP rate limits work.
  app.set('trust proxy', 1);
  // Security headers (nosniff, no framing, HSTS, no Referer, ...). The API only serves JSON, so helmet's strict CSP is fine.
  app.use(helmet());

  app.setGlobalPrefix('api');
  app.enableCors({ origin: config.get<string>('CORS_ORIGIN', 'http://localhost:5173').split(',').map((s) => s.trim()) });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableShutdownHooks();

  if ((config.get<string>('JWT_SECRET') ?? '').length < 32) Logger.warn('JWT_SECRET is shorter than 32 characters; generate a longer one (see .env.example).', 'Bootstrap');

  // The docs list every route: on for local work, off on a server (Render sets RENDER) unless API_DOCS=1.
  const server = config.get('NODE_ENV') === 'production' || !!config.get('RENDER');
  const docs = config.get('API_DOCS') ? config.get('API_DOCS') === '1' : !server;
  if (docs) {
    const doc = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('Wordbook API').setVersion('0.2.0').addBearerAuth().build());
    SwaggerModule.setup('api/docs', app, doc);
  }

  const port = Number(config.get('PORT', 3000));
  await app.listen(port);
  Logger.log('Wordbook API on http://localhost:' + port + '/api' + (docs ? '  (docs: /api/docs)' : ''), 'Bootstrap');
}
void bootstrap();
