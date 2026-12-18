import {publishBusinessInvalidation} from '../../src/components/centropy/lib/business-invalidation'
import {useBrowserPreferences} from "../../src/components/centropy/controls/browser-preferences"
import {createRoot,hydrateRoot,type Root} from 'react-dom/client'
import {renderToString} from 'react-dom/server.browser'
import {useEffect,useLayoutEffect,useRef,useState,type Context} from 'react'
import {usePathname,useSearchParams} from 'next/navigation'
import '../../src/components/centropy/shell/centropy-base.css'
import * as authModule from '../../src/components/centropy/lib/centropy-auth'
import {CentropyAuthProvider,useCentropyAuth} from '../../src/components/centropy/lib/centropy-auth'
import {CentropyHost} from '../../src/components/centropy/shell/CentropyHost'
import {InvestigationWorkspace} from '../../src/components/centropy/shell/InvestigationWorkspace'
import {WorldWorkspace} from '../../src/components/centropy/shell/WorldWorkspace'
import {PendingEffects} from '../../src/components/centropy/thread/PendingEffects'
import {SettingsDialog} from '../../src/components/centropy/controls/SettingsDialog'
import {centropyGet} from '../../src/components/centropy/lib/api'
import type {WorkAggregateView} from '../../src/components/centropy/product/contracts'
import {useWorkspaceInteraction,useWorkspaceTargets,useWorkspaceThread} from '../../src/components/centropy/shell/workspace-interaction'

Object.assign(window, {invalidateCanvasAuthority() {
  publishBusinessInvalidation({tags:['authority'],source:'manual'})
}, invalidateCanvas(paths: string[]) {
  for (const path of paths) publishBusinessInvalidation({tags:['work','company-brain'],source:'manual',path})
}})

type HydrationReceipt={serverMarkup:string;ownerResolvedBeforeHydration:boolean;recoverableErrors:string[]}
declare global {interface Window {__workspaceHydration?:HydrationReceipt}}

function ResolvedOwnerHydration() {
  const auth=useCentropyAuth(),authRef=useRef(auth),element=useRef<HTMLDivElement>(null),hydratedRoot=useRef<Root|null>(null)
  authRef.current=auth
  const ready=Boolean(auth.session&&auth.role==='owner'&&!auth.loading&&!auth.roleLoading&&!auth.roleError&&!auth.authError)
  useEffect(()=>{
    if(!ready||!element.current||hydratedRoot.current)return
    // The isolated bundle exposes the existing context only to bridge the real
    // fixture provider's already-verified value into a separate hydration root.
    // No production auth module or authorization decision is replaced.
    const AuthContext=(authModule as typeof authModule&{__FixtureAuthContext:Context<ReturnType<typeof useCentropyAuth>>}).__FixtureAuthContext
    const verified=authRef.current
    const tree=(value:typeof verified)=><AuthContext.Provider value={value}><CentropyHost><InvestigationWorkspace/></CentropyHost></AuthContext.Provider>
    const serverMarkup=renderToString(tree({...verified,session:null,role:null,loading:true,roleLoading:false}))
    const receipt:HydrationReceipt={serverMarkup,ownerResolvedBeforeHydration:true,recoverableErrors:[]}
    window.__workspaceHydration=receipt
    element.current.innerHTML=serverMarkup
    hydratedRoot.current=hydrateRoot(element.current,tree(verified),{onRecoverableError(error){receipt.recoverableErrors.push(error instanceof Error?error.message:String(error))}})
  },[ready])
  useEffect(()=>()=>{hydratedRoot.current?.unmount()},[])
  return <div data-hydration-fixture><div ref={element}/></div>
}

function PendingReviewRoute({workId,revision}:{workId:string;revision:string}) {
  const [aggregate,setAggregate]=useState<WorkAggregateView|null>(null)
  const [readRevision,setReadRevision]=useState(0)
  const interaction=useWorkspaceInteraction(),element=useRef<HTMLDivElement>(null)
  useWorkspaceThread(workId)
  useWorkspaceTargets(workId,null)
  useLayoutEffect(()=>{const current=element.current;return()=>interaction.captureFocus(current)},[interaction])
  useEffect(()=>{let active=true;void centropyGet<{work:WorkAggregateView}>(`works/${workId}`).then(result=>{if(active)setAggregate(result.work)});return()=>{active=false}},[workId,readRevision])
  return <div className="ct-app" ref={element} data-pending-revision={revision}>{aggregate?<PendingEffects aggregate={aggregate} current refreshKey={workId} onChanged={()=>setReadRevision(value=>value+1)}/>:<p>Loading authored PendingEffects fixture…</p>}</div>
}
function SettingsReviewRoute({revision}:{revision:string}) {
  const browser=useBrowserPreferences()
  const interaction=useWorkspaceInteraction(),element=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{const current=element.current;return()=>interaction.captureFocus(current)},[interaction])
  return <div className="ct-app" ref={element} data-settings-revision={revision}><SettingsDialog browser={browser} initialArea="preferences" onClose={()=>{}} onChanged={()=>{}}/></div>
}
function FixtureRouter(){
  const pathname=usePathname(),search=useSearchParams()
  if(pathname==='/centropy/__settings-fixture')return <SettingsReviewRoute key={search.toString()} revision={search.get('revision')!}/>
  if(pathname==='/centropy/world')return <WorldWorkspace/>
  return pathname==='/centropy/__pending-fixture'?<PendingReviewRoute key={search.toString()} workId={search.get('workId')!} revision={search.get('revision')!}/>:<InvestigationWorkspace/>
}
createRoot(document.getElementById('root')!).render(<CentropyAuthProvider>{new URLSearchParams(location.search).has('hydrateClosedShell')?<ResolvedOwnerHydration/>:<CentropyHost><FixtureRouter/></CentropyHost>}</CentropyAuthProvider>)
