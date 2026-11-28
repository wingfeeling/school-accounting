import { createApp } from './app.js';

const handle = createApp();

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/')) return handle(request, env);
    return env.ASSETS.fetch(request); // 網頁介面（public/ 資料夾）
  },
};
