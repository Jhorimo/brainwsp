import { IsBoolean, IsEmail, IsInt, IsOptional, MaxLength, Min } from 'class-validator';

export class VersionDto {
  @IsInt() @Min(0) version!: number;
}

export class PassDto extends VersionDto {
  @IsEmail() correo!: string;
}

export class CheckUserDto {
  @IsEmail() @MaxLength(254) correo!: string;
  @IsOptional() @IsBoolean() habilitar?: boolean;
}

export class StageDto extends VersionDto {
  @IsInt() etapa_id!: number;
}
