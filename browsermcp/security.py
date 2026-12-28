import hmac, json, re
SENSITIVE=re.compile(r'(authorization|cookie|token|secret|password|license.?key|api.?key)',re.I)
class SecurityError(ValueError): pass
class Auth:
 def __init__(self,token): self.token=token
 def authorized(self,header):
  value=(header or '').removeprefix('Bearer ')
  return bool(value) and hmac.compare_digest(value,self.token)
class PairingAuth:
 """Authenticate WebSockets through a non-URL Sec-WebSocket-Protocol credential."""
 PREFIX='browsermcp.v1.'
 def __init__(self,secret): self.secret=secret
 def _candidate(self,header):
  for protocol in (header or '').split(','):
   protocol=protocol.strip()
   if protocol.startswith(self.PREFIX): return protocol[len(self.PREFIX):]
  return ''
 def authorized(self,header):
  candidate=self._candidate(header)
  return bool(candidate) and hmac.compare_digest(candidate,self.secret)
 def selected_protocol(self,header):
  """Return the exact authenticated protocol offered by the client.

  RFC 6455 requires the server to echo one of the values from the client's
  Sec-WebSocket-Protocol list. Returning only ``browsermcp.v1`` would make
  browsers reject the handshake because that value wasn't offered.
  """
  for protocol in (header or '').split(','):
   protocol=protocol.strip()
   if self.authorized(protocol): return protocol
  return None
def validate_host(host,port):
 if host not in (f'127.0.0.1:{port}',f'localhost:{port}'):
  raise SecurityError('invalid Host header')
def read_json_body(stream,length,limit):
 if length<0 or length>limit: raise SecurityError('request body too large')
 try: return json.loads(stream.read(length))
 except (UnicodeDecodeError,json.JSONDecodeError) as e: raise SecurityError('invalid JSON') from e
def redact(value):
 if isinstance(value,dict): return {k:('[REDACTED]' if SENSITIVE.search(k) else redact(v)) for k,v in value.items()}
 if isinstance(value,list): return [redact(v) for v in value]
 if isinstance(value,str): return re.sub(r'Bearer\s+[A-Za-z0-9._~-]+','Bearer [REDACTED]',value)
 return value
