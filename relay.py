#!/usr/bin/env python3
"""BrowserMCP 0.5 loopback-only authenticated HTTP/WebSocket relay."""
import json,logging,os,queue,secrets,signal,sys,threading,time
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
from websockets.sync.server import serve
from browsermcp.security import Auth,PairingAuth,SecurityError,read_json_body,redact,validate_host

VERSION='0.5.1'; HTTP_HOST=WS_HOST='127.0.0.1'; MCP_PORT=int(os.getenv('BROWSERMCP_HTTP_PORT','9275')); WS_PORT=int(os.getenv('BROWSERMCP_WS_PORT','9274')); MAX_BODY=1_048_576; MAX_WS=1_048_576
TOKEN_FILE=Path(os.getenv('BROWSERMCP_TOKEN_FILE',Path.home()/'.browsermcp/session-token'))
PAIRING_FILE=Path(os.getenv('BROWSERMCP_PAIRING_FILE',Path.home()/'.browsermcp/pairing-secret'))
def load_secret(env_name,path):
 value=os.getenv(env_name)
 if value:return value
 path.parent.mkdir(mode=0o700,parents=True,exist_ok=True);path.parent.chmod(0o700)
 if path.exists():path.chmod(0o600);return path.read_text().strip()
 value=secrets.token_urlsafe(32);path.write_text(value);path.chmod(0o600);return value
AUTH=Auth(load_secret('BROWSERMCP_SESSION_TOKEN',TOKEN_FILE));PAIRING=PairingAuth(load_secret('BROWSERMCP_PAIRING_SECRET',PAIRING_FILE)); log=logging.getLogger('browsermcp'); logging.basicConfig(level=logging.INFO,format='%(asctime)s %(levelname)s %(message)s')
state: dict[str, object]={'client':None,'connected_at':None}; lock=threading.RLock(); pending={}; metrics={'requests':0,'errors':0,'ws_connections':0,'ws_disconnects':0,'started_at':time.time()}
def rpc_error(msg_id,code,message,kind='relay_error',retryable=False):return {'jsonrpc':'2.0','id':msg_id,'error':{'code':code,'message':message,'data':{'kind':kind,'retryable':retryable}}}
def call_extension_sync(msg,timeout=30):
 if not isinstance(msg,dict):return rpc_error(None,-32600,'Invalid Request','invalid_request')
 # Different HTTP and stdio clients can use the same JSON-RPC id.
 wire_id=secrets.token_hex(8)
 msg_id=msg.get('id',wire_id)
 if msg_id is not None and type(msg_id) not in (int,float,str):return rpc_error(None,-32600,'Invalid id','invalid_request')
 q=queue.Queue(1)
 with lock:
  client=state['client']
  if client is None:return rpc_error(msg_id,-32000,'Browser extension not connected','extension_disconnected',True)
  pending[wire_id]=q
 try:
  client.send(json.dumps(dict(msg,id=wire_id),separators=(',',':')))
  response=q.get(timeout=timeout)
  if response is None:return rpc_error(msg_id,-32000,'Extension disconnected; outcome unknown','extension_disconnected')
  response['id']=msg_id
  return response
 except queue.Empty:return rpc_error(msg_id,-32002,'Extension response timeout; outcome unknown','timeout')
 except Exception:return rpc_error(msg_id,-32001,'Extension transport failed; outcome unknown','transport_error')
 finally:
  with lock:pending.pop(wire_id,None)
def websocket_handler(ws):
 origin=ws.request.headers.get('Origin','')
 protocols=ws.request.headers.get('Sec-WebSocket-Protocol')
 if not (origin.startswith('chrome-extension://') or origin in ('http://127.0.0.1','http://localhost')):ws.close(1008,'invalid origin');return
 if not PAIRING.authorized(protocols):metrics['errors']+=1;ws.close(1008,'pairing required');return
 with lock:
  busy=state['client'] is not None
  if not busy:
   state['client']=ws;state['connected_at']=time.time();metrics['ws_connections']+=1
 if busy:ws.close(1008,'extension already connected');return
 log.info('extension connected origin=%s',origin.split('://')[0])
 try:
  for raw in ws:
   if len(raw)>MAX_WS:ws.close(1009,'payload too large');break
   try:msg=json.loads(raw)
   except (ValueError,RecursionError):continue
   if not isinstance(msg,dict):continue
   if 'id' not in msg and 'method' in msg:
    print(json.dumps(redact(msg)),flush=True)
   elif isinstance(msg.get('id'),str) and ('result' in msg or 'error' in msg):
    with lock:q=pending.pop(msg['id'],None)
    if q is not None:q.put_nowait(msg)
 finally:
  with lock:
   if state['client'] is ws:
    state['client']=None;state['connected_at']=None
    for q in pending.values():q.put_nowait(None)
    pending.clear()
   metrics['ws_disconnects']+=1
  log.info('extension disconnected')
def select_pairing_subprotocol(connection,offered):
 for protocol in offered:
  selected=PAIRING.selected_protocol(protocol)
  if selected:return selected
 return None
class Handler(BaseHTTPRequestHandler):
 server_version='BrowserMCP/'+VERSION
 def _json(self,status,payload):
  data=json.dumps(redact(payload),separators=(',',':')).encode();self.send_response(status);self.send_header('Content-Type','application/json');self.send_header('Cache-Control','no-store');self.send_header('X-Content-Type-Options','nosniff');self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
 def _preflight(self,auth=False):
  try:validate_host(self.headers.get('Host',''),MCP_PORT)
  except SecurityError as e:self._json(421,{'error':{'code':'INVALID_HOST','message':str(e)}});return False
  if auth and not AUTH.authorized(self.headers.get('Authorization')):self._json(401,{'error':{'code':'UNAUTHORIZED','message':'Valid Bearer session required'}});return False
  return True
 def do_GET(self):
  metrics['requests']+=1
  if not self._preflight(self.path!='/health'):return
  with lock:connected=state['client'] is not None
  if self.path=='/health':self._json(200,{'name':'browser-mcp','version':VERSION,'status':'ok','extensionConnected':connected,'uptimeSeconds':round(time.time()-metrics['started_at'],3),'metrics':metrics});return
  if self.path=='/license':self._json(200,{'valid':None,'configured':True});return
  self._json(404,{'error':{'code':'NOT_FOUND','message':'Not found'}})
 def do_POST(self):
  metrics['requests']+=1
  if not self._preflight(True):return
  if self.path!='/mcp':self._json(404,{'error':{'code':'NOT_FOUND','message':'Not found'}});return
  try:msg=read_json_body(self.rfile,int(self.headers.get('Content-Length','-1')),MAX_BODY)
  except (SecurityError,ValueError) as e:metrics['errors']+=1;self._json(413 if 'large' in str(e) else 400,rpc_error(None,-32700,str(e),'invalid_request'));return
  if isinstance(msg,dict) and msg.get('method')=='notifications/initialized' and 'id' not in msg:
   self.send_response(202);self.send_header('Content-Length','0');self.end_headers();return
  self._json(200,call_extension_sync(msg))
 def do_OPTIONS(self):self._json(405,{'error':{'code':'CORS_DISABLED','message':'Cross-origin access is disabled'}})
 def log_message(self,format,*args):log.info('%s %s',self.client_address[0],redact(format%args))
def start_http():ThreadingHTTPServer((HTTP_HOST,MCP_PORT),Handler).serve_forever()
def handle_stdio():
 for line in sys.stdin:
  try:msg=json.loads(line)
  except json.JSONDecodeError:continue
  if isinstance(msg,dict) and msg.get('method')=='notifications/initialized' and 'id' not in msg:continue
  print(json.dumps(call_extension_sync(msg)),flush=True)
def main():
 threading.Thread(target=start_http,daemon=True).start();threading.Thread(target=handle_stdio,daemon=True).start()
 log.info('v%s HTTP http://%s:%s WS ws://%s:%s token=%s',VERSION,HTTP_HOST,MCP_PORT,WS_HOST,WS_PORT,TOKEN_FILE)
 with serve(websocket_handler,WS_HOST,WS_PORT,select_subprotocol=select_pairing_subprotocol,max_size=MAX_WS,compression=None,ping_interval=20,ping_timeout=20,close_timeout=5) as server:server.serve_forever()
if __name__=='__main__':
 try:main()
 except KeyboardInterrupt:pass
