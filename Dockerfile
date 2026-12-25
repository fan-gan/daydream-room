# 抖音云托管 (cloud.douyin.com) 标准合规 Dockerfile
# - 使用火山引擎国内镜像源
# - 监听 8000 端口 + 实现 GET /v1/ping + 根目录 /opt/application/run.sh 可执行启动脚本
FROM public-cn-beijing.cr.volces.com/public/node:18-alpine
WORKDIR /opt/application
COPY server.js /opt/application/server.js
COPY run.sh /opt/application/run.sh
RUN chmod a+x /opt/application/run.sh
ENV PORT=8000
EXPOSE 8000
CMD ["/opt/application/run.sh"]
