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
    let event, ack, view;
    const sleep = () => new Promise(r => setTimeout(r, 50));
    window.jarvisWindow = { publishWorkspace: async (_, s) => { view = s.view; }, acknowledgeWorkspace: async (_, id, ok) => { ack = { id, ok }; }, onWorkspaceEvent: f => { event = f; return () => { }; }, connectWorkspace: async () => { }, disconnectWorkspace: async () => { } };
    const {settingsDraft}=await import('/src/ui/settingsDraft.ts');
    const drafts={settings:settingsDraft({})};
    function Test() {
        const [p, set] = R.useState('chat');
        useWorkspaceDisplay('fixture', p, set);
        return R.createElement('div', { className: 'desktop-page-content', 'data-destination': p }, p === 'settings' ? R.createElement(DesktopSettings, { controller: { account: null, drafts }, openAppearance: () => { } }) : null);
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
    await navigate('settings','personality','edit');
    const field=()=>document.querySelector('.settings-content textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field(),'Sample draft');
    field().dispatchEvent(new Event('input',{bubbles:true}));
    await navigate('home',undefined,'away');
    await navigate('settings','personality','return');
    if(field().value!=='Sample draft') throw Error('Settings draft lost during navigation');
    return '7 destinations acknowledged, unsupported destination refused, inline draft restored';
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
