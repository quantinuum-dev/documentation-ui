import { subscribeToTheme } from './darkMode'

// This script sets up event listeners to set the appropriate css class in the DOM for the current theme. It's intended to be executed in the head of the document hence it is immediately invoked (IIFE).
;(() => {
  const applyTheme = (theme: 'dark' | 'light') => {
    document.documentElement.setAttribute('data-theme', theme)
    document.body?.setAttribute('data-theme', theme)
  }

  let currentTheme: 'dark' | 'light' = 'light'
  subscribeToTheme(({ isDark }) => {
    currentTheme = isDark ? 'dark' : 'light'
    applyTheme(currentTheme)
  })

  if (!document.body) {
    document.addEventListener('DOMContentLoaded', () => applyTheme(currentTheme), { once: true })
  }
})()
