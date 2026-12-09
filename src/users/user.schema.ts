import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

@Schema({ collection: 'users', timestamps: true })
export class User {
  @Prop({ required: true, trim: true }) name: string;
  @Prop({ required: true, unique: true, lowercase: true, trim: true }) email: string;
  /** scrypt hash `salt:hash` (base64). Never returned by the API — see `publicUser`. */
  @Prop({ required: true }) passwordHash: string;
  /** admin: creates and manages courses, users, the sentence bank and the library (see AccessService). */
  @Prop({ enum: ['user', 'admin'], default: 'user' }) role: string;
  /** Plan id (daily limits, see PlanService); empty = the default plan. */
  @Prop({ default: '' }) plan: string;
  /** In every token (`v`); bumped when the password changes, so older tokens stop working. */
  @Prop({ default: 0 }) tokenVersion: number;
  /** Wrong passwords in a row; LOCK_AFTER of them lock logging in until lockedUntil. */
  @Prop({ default: 0 }) failedLogins: number;
  @Prop({ type: Date, default: null }) lockedUntil: Date | null;
}

export type UserDocument = HydratedDocument<User>;
export const UserSchema = SchemaFactory.createForClass(User);

export interface PublicUser { id: string; name: string; email: string; role: 'user' | 'admin' }

export function publicUser(u: UserDocument): PublicUser {
  return { id: String(u._id), name: u.name, email: u.email, role: u.role === 'admin' ? 'admin' : 'user' };
}
