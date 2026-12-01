"""ASGI lifecycle adapter for the Socket.IO worker, with no HTTP API."""
import asyncio
import logging

logger = logging.getLogger(__name__)


class EngineApp:
    """Own and cancel the worker task with the hosting ASGI server lifecycle."""

    def __init__(self, run, startup_grace_sec: float = 0.05):
        self.run = run
        self.startup_grace_sec = startup_grace_sec
        self.task = None

    async def __call__(self, scope, receive, send):
        """Handle worker startup/shutdown and reject HTTP/WebSocket requests."""
        if scope['type'] == 'http':
            await send({'type': 'http.response.start', 'status': 404,
                        'headers': [(b'content-type', b'text/plain')]})
            await send({'type': 'http.response.body', 'body': b'AI Engine is a WebSocket client service.'})
        elif scope['type'] == 'websocket':
            await send({'type': 'websocket.close', 'code': 1008})
        elif scope['type'] == 'lifespan':
            recv_task = None
            try:
                while True:
                    if self.task is not None and not self.task.done():
                        recv_task = asyncio.create_task(receive())
                        done, _ = await asyncio.wait(
                            {recv_task, self.task},
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        if self.task in done and recv_task not in done:
                            await asyncio.gather(self.task, return_exceptions=True)
                            logger.error('AI worker exited unexpectedly while running')
                            message = await recv_task
                            recv_task = None
                        else:
                            message = await recv_task
                            recv_task = None
                    else:
                        message = await receive()

                    if message['type'] == 'lifespan.startup':
                        if self.run is None:
                            await send({'type': 'lifespan.startup.failed', 'message': 'No AI worker configured'})
                            return
                        self.task = asyncio.create_task(self.run())
                        try:
                            await asyncio.wait_for(asyncio.shield(self.task), timeout=self.startup_grace_sec)
                        except asyncio.TimeoutError:
                            pass
                        except Exception:
                            pass
                        if self.task.done():
                            exc = None if self.task.cancelled() else self.task.exception()
                            await asyncio.gather(self.task, return_exceptions=True)
                            self.task = None
                            detail = f': {exc}' if exc else ''
                            await send({'type': 'lifespan.startup.failed', 'message': f'AI worker stopped during startup{detail}'})
                            return
                        await send({'type': 'lifespan.startup.complete'})
                    elif message['type'] == 'lifespan.shutdown':
                        await self._stop()
                        await send({'type': 'lifespan.shutdown.complete'})
                        return
            finally:
                if recv_task is not None and not recv_task.done():
                    recv_task.cancel()
                    await asyncio.gather(recv_task, return_exceptions=True)
                await self._stop()

    async def _stop(self):
        if self.task is not None:
            if not self.task.done():
                self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
            self.task = None
