import { cwd } from 'node:process'
import { Readable } from 'node:stream'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { recommend } from './api/recommend.js'

function recommendations(settings) {
  const install = (server) => {
    server.middlewares.use('/api/recommend', async (req, res, next) => {
      if (req.method !== 'POST') return next()

      try {
        const request = new Request('http://localhost/api/recommend', {
          method: 'POST',
          headers: req.headers,
          body: Readable.toWeb(req),
          duplex: 'half',
        })
        const response = await recommend(request, settings)
        res.writeHead(response.status, Object.fromEntries(response.headers))
        res.end(await response.text())
      } catch (error) {
        next(error)
      }
    })
  }

  return {
    name: 'seans-recommendations',
    configureServer: install,
    configurePreviewServer: install,
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  plugins: [react(), recommendations(loadEnv(mode, cwd(), ['VITE_FB_API_KEY', 'VITE_TMDB_KEY', 'OPENROUTER_']))],
}))
