// Run with Electron while the local Vite preview is listening on port 5178.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-route-')));
const check = (async () => {
    const R = (await import('/node_modules/.vite/deps/react.js')).default;
    const D = (await import('/node_modules/.vite/deps/react-dom_client.js')).default;
    const { useWorkspaceDisplay } = await import('/src/chat/useWorkspaceDisplay.ts');
    const { DesktopSettings } = await import('/src/ui/DesktopSettings.tsx');
    const {DesktopFactory}=await import('/src/chat/DesktopFactory.tsx');
    const data=await import('/src/chat/factory-data.ts');
    let event, ack, view;
    const sleep = () => new Promise(r => setTimeout(r, 50));
    window.jarvisWindow = { publishWorkspace: async (_, s) => { view = s.view; }, acknowledgeWorkspace: async (_, id, ok) => { ack = { id, ok }; }, onWorkspaceEvent: f => { event = f; return () => { }; }, connectWorkspace: async () => { }, disconnectWorkspace: async () => { } };
    window.jarvisWindow.workspace=async (operation,input)=>{
        if(operation==='factoryProjects') return data.sampleProjects();
        if(operation==='factoryTask') return data.sampleDetail(input.id);
        if(operation==='factoryBoard') return data.sampleBoard();
        throw Error(operation);
    };
    const {settingsDraft}=await import('/src/ui/settingsDraft.ts');
    const drafts={settings:settingsDraft({})};
    let display, setVoice;
    function Test() {
        const [p, set] = R.useState('chat');
        const [voice,change]=R.useState(false);
        setVoice=change;
        display=useWorkspaceDisplay('fixture', p, set, voice);
        return R.createElement('div', { className: 'desktop-page-content', 'data-destination': p }, p === 'factory' ? R.createElement(DesktopFactory,{account:null}) : p === 'settings' ? R.createElement(DesktopSettings, { controller: { account: null, settingsBaseline: {}, drafts }, openAppearance: () => { } }) : null);
    }
    D.createRoot(document.body.appendChild(document.createElement('div'))).render(R.createElement(Test));
    for (let i = 0; !event && i < 50; i++)
        await sleep();
    delete window.jarvisWindow;
    event({ type: 'ready' });
    for (const section of ['voice', 'personality', 'memory', 'projects', 'jarvis', 'routines', 'credentials', 'backend']) {
        event({ type: 'command', command: { operation: 'navigate', page: 'settings', section, commandId: section }, expiresAt: Date.now() + 3500 });
        for (let i = 0; i < 80 && ack?.id !== section; i++)
            await sleep();
        if (ack?.id !== section || ack.ok !== (section !== 'backend') || ack.ok && view.section !== section)
            throw Error(section + ' ' + JSON.stringify({ ack, view }));
    }
    async function navigate(page,section,id) {
        event({type:'command',command:{operation:'navigate',page,section,commandId:id},expiresAt:Date.now()+3500});
        for(let i=0;i<80&&ack?.id!==id;i++) await sleep();
        if(ack?.id!==id||!ack.ok) throw Error(id);
    }
    // The browser agent sends a transient progress stream through the result channel.
    for(const operation of ["create","update"]){
        const commandId="status-"+operation;
        const progress={renderer:"text",title:"Browser task",source:{id:"now"},data:{content:"Checking the page"}};
        event({type:"command",command:{operation,viewId:"browserTask_fixture",view:progress,commandId},expiresAt:Date.now()+3500});
        for(let i=0;i<80&&ack?.id!==commandId;i++)await sleep();
        if(ack?.id!==commandId||!ack.ok||display.display.windows.length||display.display.panelOpen||view.page!=="settings")
            throw Error("Browser progress changed the workspace or was not acknowledged");
    }
    await navigate('settings','personality','edit');
    const field=()=>document.querySelector('.settings-content textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field(),'Sample draft');
    field().dispatchEvent(new Event('input',{bubbles:true}));
    await navigate('home',undefined,'away');
    await navigate('settings','personality','return');
    if(field().value!=='Sample draft') throw Error('Settings draft lost during navigation');
    async function factory(id,target,expected) {
        event({type:'command',command:{operation:'navigate',page:'factory',...target,commandId:id},expiresAt:Date.now()+3500});
        for(let i=0;i<80&&ack?.id!==id;i++) await sleep();
        if(ack?.id!==id||ack.ok!==expected) throw Error(id+' '+JSON.stringify({ack,view}));
        if(expected && (view.taskId!==target.taskId||view.issueNumber!==target.issueNumber)) throw Error('Wrong visible Factory item');
    }
    await factory('task',{taskId:'31',issueNumber:37},true);
    await factory('mismatch',{taskId:'31',issueNumber:42},false);
    await factory('issue',{issueNumber:42},true);
    await factory('missing',{issueNumber:3000},false);
    const result={title:"Sample",renderer:"text"};
    display.openView("example",result);
    await sleep();
    for(const [minimise,browser] of [[false,false],[true,false],[true,true]]){
        display.panel.current={windows:browser?[{viewId:"web-1"}]:[]};
        display.openView("example",result);
        window.jarvisWindow={workspace:async()=>({settings:{voice:{minimizeWindowsOnVoiceStart:minimise}}})};
        setVoice(true);
        await sleep();await sleep();
        if(display.display.windows[0].minimised!==minimise||display.display.panelOpen!==(browser||!minimise))
            throw Error('Voice changed the wrong views');
        setVoice(false);await sleep();
    }
    return 'Settings, draft restoration, Factory and voice panel preference passed';
});
app.whenReady().then(async () => {
    const window = new BrowserWindow({
        show: false,
        webPreferences: { sandbox: true, backgroundThrottling: false }
    });
    await window.loadURL('http://127.0.0.1:5178/');
    console.log(await window.webContents.executeJavaScript('(' + check.toString() + ')()'));
    app.exit(0);
}).catch(error => {
    console.error(error);
    app.exit(1);
});
