import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { DeskBar } from './components/DeskBar'
import { DeskMenu } from './components/DeskMenu'
import { MenubarApp } from './components/MenubarApp'
import { ThemeProvider } from './lib/ThemeContext'
import './index.css'
import './suite.css'
import { SuiteStyle } from './lib/ui'

// The small panels load the same bundle and say in the address which one they are
const Screen = { '#menubar': MenubarApp, '#desk': DeskBar, '#desk-menu': DeskMenu }[window.location.hash] ?? App

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider>
      <SuiteStyle />
      <Screen />
    </ThemeProvider>
  </React.StrictMode>
)
