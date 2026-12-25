import { createRoot } from 'react-dom/client'
import '@xyflow/react/dist/style.css'
import './styles/tokens.css'
import './styles/reactflow-theme.css'
import App from './App'

createRoot(document.getElementById('root')!).render(<App />)
