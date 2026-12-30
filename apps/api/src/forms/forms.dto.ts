import { IsEmail, IsInt, Min } from 'class-validator';

export class VersionDto {
  @IsInt() @Min(0) version!: number;
}

export class PassDto extends VersionDto {
  @IsEmail() correo!: string;
}

export class StageDto extends VersionDto {
  @IsInt() etapa_id!: number;
}
