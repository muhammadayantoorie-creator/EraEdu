import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { Toaster } from 'react-hot-toast'
import App from './App'
import './index.css'
import './era-theme.css'

const routerBasename = import.meta.env.BASE_URL.replace(/\/$/, '')

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter basename={routerBasename}>
      <App />
      <Toaster
        position="top-center"
        containerStyle={{ zIndex: 99999 }}
        toastOptions={{
          duration: 4500,
          className: 'max-w-md font-medium shadow-lg',
          error: {
            duration: 5500,
            className: 'max-w-md bg-red-50 text-red-800 border border-red-200 font-medium shadow-lg',
          },
          success: {
            duration: 3500,
            className: 'max-w-md bg-primary-50 text-primary-800 border border-primary-200 font-medium shadow-lg',
          },
        }}
      />
    </BrowserRouter>
  </React.StrictMode>,
)
