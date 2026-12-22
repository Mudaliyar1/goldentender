import { Schema, model, ref } from './helpers.js';

export const ThemeVersion = model('ThemeVersion', {
  number: { type: Number, required: true, unique: true },
  name: { type: String, required: true },
  settings: { type: Schema.Types.Mixed, required: true },
  actor: ref('User'),
});
