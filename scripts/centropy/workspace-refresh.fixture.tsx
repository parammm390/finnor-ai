import {createRoot} from 'react-dom/client'
import {CentropyAuthProvider} from '../../src/components/centropy/lib/centropy-auth'
import {publishBusinessInvalidation} from '../../src/components/centropy/lib/business-invalidation'
import {CentropyWorkspace} from '../../src/components/centropy/shell/CentropyWorkspace'
Object.assign(window, {invalidateCanvasAuthority() {
  publishBusinessInvalidation({tags:['authority'],source:'manual'})
}, invalidateCanvas(paths: string[]) {
  for (const path of paths) publishBusinessInvalidation({tags:['work','company-brain'],source:'manual',path})
}})
createRoot(document.getElementById('root')!).render(<CentropyAuthProvider><CentropyWorkspace/></CentropyAuthProvider>)
