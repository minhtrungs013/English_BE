import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import { isValidObjectId } from 'mongoose';

@Injectable()
export class ParseObjectIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!isValidObjectId(value)) throw new BadRequestException('Invalid id.');
    return value;
  }
}

/** Route params are decoded already; decoding again (older clients encoded twice) must not turn a stray "%" into a 500. */
export function decodeParam(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}
