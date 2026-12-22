import mongoose from 'mongoose';

export const { Schema } = mongoose;

export const model = (name, definition, options = {}) => mongoose.models[name]
  || mongoose.model(name, new Schema(definition, { timestamps: true, ...options }));

export const ref = (name, required = true) => ({ type: Schema.Types.ObjectId, ref: name, required });

export const money = new Schema({ minor: Number, currency: String }, { _id: false });

export function closingEndFor(value) {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(`${value}T23:59:59.999+05:30`);
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}
