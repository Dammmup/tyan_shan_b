import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { preferPublicDns } from './common/utils/mongo-dns';
import { AppModule } from './app.module';

async function bootstrap() {
  // Before Nest boots Mongoose (mongodb+srv SRV lookup)
  preferPublicDns();

  const app = await NestFactory.create(AppModule);
  const config = app.get(ConfigService);

  app.setGlobalPrefix('api/v1');
  app.use(helmet());
  app.enableCors({
    origin: config.get<string>('CORS_ORIGIN', 'http://localhost:5173'),
    credentials: true,
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // The API description is for developers; a working till does not publish it.
  if (config.get<string>('API_DOCS') === '1') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Tyan Shan Restaurant API')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    SwaggerModule.setup(
      'docs',
      app,
      SwaggerModule.createDocument(app, swaggerConfig),
    );
  }
  app.enableShutdownHooks();

  // Render/Railway inject PORT; bind 0.0.0.0 so the platform health check sees an open port
  const port = Number(process.env.PORT ?? config.get('PORT') ?? 3000);
  await app.listen(port, '0.0.0.0');
  console.log(`API listening on 0.0.0.0:${port}  /api/v1`);
}

void bootstrap();
