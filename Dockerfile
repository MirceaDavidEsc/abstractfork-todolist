FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TODOLIST_HOST=0.0.0.0 \
    TODOLIST_PORT=8765 \
    TODOLIST_DATA_DIR=/data \
    TODOLIST_SETTINGS=/data/todo_py.ini \
    TODOLIST_DEFAULT_FILE=Projects.tdl

WORKDIR /app

COPY app ./app
COPY run.py ./run.py

EXPOSE 8765

CMD ["python3", "run.py"]
