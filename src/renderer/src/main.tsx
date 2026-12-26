import React from 'react'
import ReactDOM from 'react-dom/client'
import '@xterm/xterm/css/xterm.css'
import './styles.css'
import { initAppearanceBeforeMount } from './appearance'
import { terminalRegistry } from './terminal/registry'
import App from './App'

// Apply the saved appearance before the first render so no default theme flashes
// and terminals created during the first mount start with the saved fonts/theme.
const initialAppearance = initAppearanceBeforeMount()
terminalRegistry.applySnapshot(initialAppearance)

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
