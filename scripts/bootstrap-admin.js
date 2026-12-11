import mongoose from 'mongoose';
import { loadConfig } from '../src/config.js';
import { connectDatabase, User } from '../src/db.js';
import { emailField, nameField, passwordField } from '../src/auth.js';
import { hashPassword } from '../src/security.js';

try {
  const email = emailField.parse(process.env.BOOTSTRAP_EMAIL);
  const name = nameField.parse(process.env.BOOTSTRAP_NAME);
  const password = passwordField.min(16).parse(process.env.BOOTSTRAP_PASSWORD);
  await connectDatabase(loadConfig());
  await User.createIndexes();
  if (await User.exists({ role: 'superadmin' })) throw new Error('A super administrator already exists.');
  await User.create({ _id: new mongoose.Types.ObjectId('000000000000000000000001'), name, email,
    passwordHash: await hashPassword(password), role: 'superadmin', verifiedAt: new Date() });
  console.log('Super administrator created. Enroll an authenticator on the first production sign-in.');
} catch (error) {
  console.error('Bootstrap failed. Check the supplied fields, connectivity and whether an administrator already exists.', error.name);
  process.exitCode = 1;
} finally { await mongoose.disconnect(); }
