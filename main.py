import logging
import uvicorn

if __name__ == "__main__":
    # 让 app.* 模块的 logger.info() 能输出到控制台
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
    uvicorn.run("app.application:app", host="127.0.0.1", port=8000, reload=True, log_level="info")
