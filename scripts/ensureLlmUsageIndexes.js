/** One-off / deploy step: creates the AI usage indexes. Usage: npm run migrate:llm-usage-indexes */
import 'dotenv/config';
import mongoose from 'mongoose';
import { ensureLlmUsageIndexes } from '../src/services/ai/llmUsageIndexes.js';

await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
const result = await ensureLlmUsageIndexes();
console.log(JSON.stringify(result, null, 2));
await mongoose.disconnect();
process.exit(result.failed.length ? 1 : 0);
