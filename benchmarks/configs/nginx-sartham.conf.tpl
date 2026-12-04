# Nginx front for the Sartham lanes when edge_mode=0.
# Rendered by /benchmarks/scripts/manage-stack.sh. Placeholders:
#   __LISTEN_PORT__, __RUNTIME_DIR__, __WRITER_SERVERS__, __READER_SERVERS__
# PostgreSQL mode: writer and reader pools both list all N workers.
# SQLite mode: writers = worker 0 only; readers = workers 1..N-1 with worker 0 as backup.
worker_processes auto;
pid __RUNTIME_DIR__/nginx.pid;
error_log __RUNTIME_DIR__/logs/nginx-error.log warn;

events {
    worker_connections 8192;
    multi_accept on;
}

http {
    access_log off;
    sendfile on;
    tcp_nopush on;
    keepalive_timeout 65;
    client_body_temp_path __RUNTIME_DIR__/tmp/body;
    proxy_temp_path __RUNTIME_DIR__/tmp/proxy;
    fastcgi_temp_path __RUNTIME_DIR__/tmp/fastcgi;
    uwsgi_temp_path __RUNTIME_DIR__/tmp/uwsgi;
    scgi_temp_path __RUNTIME_DIR__/tmp/scgi;

    upstream cms_writers {
        least_conn;
__WRITER_SERVERS__
        keepalive 256;
    }

    upstream cms_readers {
        least_conn;
__READER_SERVERS__
        keepalive 256;
    }

    map $request_method $cms_pool {
        default cms_writers;
        GET     cms_readers;
        HEAD    cms_readers;
    }

    server {
        listen 127.0.0.1:__LISTEN_PORT__ reuseport;
        server_name _;

        location / {
            proxy_pass http://$cms_pool;
            proxy_http_version 1.1;
            proxy_set_header Connection "";
            proxy_set_header Host $host;
            proxy_set_header X-Forwarded-For $remote_addr;
            proxy_set_header X-Forwarded-Proto $scheme;
        }
    }
}
