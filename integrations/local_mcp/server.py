"""ARGENT 本地 stdio MCP；无需启动 HTTP 服务。"""
import argparse
from pathlib import Path
from mcp.server.fastmcp import FastMCP
from local_authority import LocalAuthority

def build_server(authority):
    mcp = FastMCP("argent-local")
    @mcp.tool()
    def memory_status() -> dict:
        """返回已配置的本地访问能力；不输出路径或资料。"""
        return {"state":"local","content_authorized":authority.allow_content,"write_enabled":False,"transport":"stdio"}
    @mcp.tool()
    def persona_read(document: str = "persona") -> dict:
        """读取明确选定目录中的治理文档并附原始 SHA-256。"""
        return authority.persona(document)
    @mcp.tool()
    def memory_search(query: str, limit: int = 8) -> dict:
        """仅在操作者授权的事件目录检索，返回来源候选。"""
        return authority.search(query,limit)
    @mcp.tool()
    def memory_resolve(references: list[str], max_chars: int = 3500) -> dict:
        """回读授权事件的完整内容及源哈希；不隐式跨目录。"""
        return authority.resolve(references,max_chars)
    return mcp

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root",type=Path,required=True)
    p.add_argument("--allow-content",action="store_true",help="明确授权所选本地客户端读取该目录中的资料")
    a = p.parse_args()
    build_server(LocalAuthority(a.root,allow_content=a.allow_content)).run(transport="stdio")
if __name__ == "__main__":
    main()
