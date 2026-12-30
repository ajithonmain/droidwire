import { installBridge } from './bridge'
import './webkit.css'

// window.droidwire must exist before any screen module is evaluated.
installBridge()
void import('./renderer/main.tsx')
