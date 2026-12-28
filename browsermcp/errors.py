def tool_error(code,message,retryable=False,details=None):
 error={'code':code,'message':message,'retryable':retryable,'details':details or {}}
 return {'isError':True,'content':[{'type':'text','text':f'{code}: {message}'}],'structuredContent':{'error':error}}
