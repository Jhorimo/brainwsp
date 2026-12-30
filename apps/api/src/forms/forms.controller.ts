import { Body, Controller, Get, NotFoundException, Param, ParseIntPipe, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Readable } from 'node:stream';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { pipeToResponse } from '../common/pipe-stream';
import type { JwtUser } from '../common/types/jwt-user';
import { PassDto, StageDto, VersionDto } from './forms.dto';
import { FormsService } from './forms.service';

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

// Sin ModuleAccessGuard a propósito: el acceso lo da el CRM por persona, no el plan ni el rol
// (tampoco el propietario ve nada si el CRM no se lo dio).
@ApiTags('Forms')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('forms')
export class FormsController {
  constructor(private readonly service: FormsService) {}

  @Get()
  list(@CurrentUser() user: JwtUser) {
    return this.service.list(user);
  }

  @Get('access')
  access(@CurrentUser() user: JwtUser) {
    return this.service.hasForms(user);
  }

  @Get(':connection/:form/responses')
  responses(@CurrentUser() user: JwtUser, @Param('connection') connection: string, @Param('form', ParseIntPipe) form: number, @Query('q') q?: string, @Query('tomada') tomada?: string) {
    return this.service.responses(user, connection, form, { q, tomada });
  }

  @Get(':connection/responses/:id')
  detail(@CurrentUser() user: JwtUser, @Param('connection') connection: string, @Param('id', ParseIntPipe) id: number) {
    return this.service.detail(user, connection, id);
  }

  @Get(':connection/responses/:id/chat')
  chat(@CurrentUser() user: JwtUser, @Param('connection') connection: string, @Param('id', ParseIntPipe) id: number) {
    return this.service.chat(user, connection, id);
  }

  // Se reenvía tal como llega, sin guardarlo.
  @Get(':connection/responses/:id/files/:key')
  async file(@CurrentUser() user: JwtUser, @Param('connection') connection: string, @Param('id', ParseIntPipe) id: number, @Param('key') key: string, @Res() res: Response, @Query('download') download?: string) {
    const file = await this.service.file(user, connection, id, key);
    const type = (file.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!file.body || !IMAGE_TYPES.has(type)) throw new NotFoundException('Ya no está disponible');
    res.setHeader('Content-Type', type);
    const length = file.headers.get('content-length');
    if (length) res.setHeader('Content-Length', length);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${key.replace(/[^\w-]/g, '')}-${id}.${type.split('/')[1].replace('jpeg', 'jpg')}"`);
    pipeToResponse(Readable.fromWeb(file.body as Parameters<typeof Readable.fromWeb>[0]), res);
  }

  @Post(':connection/responses/:id/take')
  take(@CurrentUser() user: JwtUser, @Param('connection') connection: string, @Param('id', ParseIntPipe) id: number, @Body() dto: VersionDto) {
    return this.service.act(user, connection, id, 'tomar', dto);
  }

  @Post(':connection/responses/:id/release')
  release(@CurrentUser() user: JwtUser, @Param('connection') connection: string, @Param('id', ParseIntPipe) id: number, @Body() dto: VersionDto) {
    return this.service.act(user, connection, id, 'soltar', dto);
  }

  @Post(':connection/responses/:id/pass')
  pass(@CurrentUser() user: JwtUser, @Param('connection') connection: string, @Param('id', ParseIntPipe) id: number, @Body() dto: PassDto) {
    return this.service.act(user, connection, id, 'pasar', dto);
  }

  @Put(':connection/responses/:id/stage')
  stage(@CurrentUser() user: JwtUser, @Param('connection') connection: string, @Param('id', ParseIntPipe) id: number, @Body() dto: StageDto) {
    return this.service.act(user, connection, id, 'etapa', dto);
  }
}
