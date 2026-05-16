import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],

  test: {
    globals: true,
    environment: 'jsdom',
    // Quét test trong src/ (vị trí đặt buildPlayOrder.test.js)
    include: ['src/**/*.test.js', 'src/**/*.spec.js'],
  },
});
