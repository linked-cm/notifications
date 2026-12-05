import {defineConfig} from 'vitest/config';
export default defineConfig({test:{include:['tests/**/*.test.ts'],exclude:['tests/integration/**'],pool:'forks',maxWorkers:1,fileParallelism:false}});
