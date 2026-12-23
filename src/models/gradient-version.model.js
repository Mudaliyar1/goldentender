import { Schema, model, ref } from './helpers.js';

export const GradientVersion = model('GradientVersion', {
  number: { type: Number, required: true, unique: true },
  name: { type: String, required: true },
  surfaceKey: String,
  settings: { type: Schema.Types.Mixed, required: true },
  actor: ref('User'),
});
