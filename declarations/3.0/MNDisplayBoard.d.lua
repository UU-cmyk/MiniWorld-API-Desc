--- @class DisplayBoard
--- 显示板管理接口 DisplayBoard
local DisplayBoard = {}
_G.DisplayBoard = DisplayBoard

--- 根据配置在指定位置创建显示板
--- @param pos table @位置坐标
--- @param cfg table @显示板配置(由Gen*BoardCfg生成)
--- @param offset table @偏移量
--- @param rot table @旋转角度
--- @param absoluteScale number @绝对缩放
--- @return number @显示板对象ID
function DisplayBoard:CreateByPos(pos, cfg, offset, rot, absoluteScale) return 0 end

--- 生成自定义UI显示板配置
--- @param CustomUi table @自定义UI配置
--- @return table @显示板配置
function DisplayBoard:GenCustomUIBoardCfg(CustomUi) return {} end

--- 生成图片显示板配置
--- @param image string @图片资源路径
--- @param fillMode number @填充模式
--- @return table @显示板配置
function DisplayBoard:GenImgBoardCfg(image, fillMode) return {} end

--- 生成进度条显示板配置
--- @param minVal number @最小值
--- @param maxVal number @最大值
--- @param curVal number @当前值
--- @param progressColor string @进度条颜色
--- @param progressBgColor string @背景颜色
--- @param progressBgColorType number @背景颜色类型
--- @param direction number @进度条方向
--- @return table @显示板配置
function DisplayBoard:GenProgressBoardCfg(minVal, maxVal, curVal, progressColor, progressBgColor, progressBgColorType, direction) return {} end

--- 生成文本显示板配置
--- @param txt string @文本内容
--- @param autoSize boolean @是否自动尺寸
--- @param fontSize number @字体大小
--- @param color string @文本颜色
--- @param richText boolean @是否富文本
--- @return table @显示板配置
function DisplayBoard:GenTxtBoardCfg(txt, autoSize, fontSize, color, richText) return {} end

--- 获取显示板颜色属性
--- @param reportid number @回调ID
--- @param playerid number @玩家ID
--- @param objId number @显示板对象ID
--- @param property number @属性类型
--- @return string @颜色值
function DisplayBoard:GetColor(reportid, playerid, objId, property) return "" end

--- 获取显示板图片属性
--- @param reportid number @回调ID
--- @param playerid number @玩家ID
--- @param objId number @显示板对象ID
--- @param property number @属性类型
--- @return string @图片资源
function DisplayBoard:GetImage(reportid, playerid, objId, property) return "" end

--- 获取显示板接口
--- @param reportid number @回调ID
--- @param playerid number @玩家ID
--- @param objid number @显示板对象ID
--- @return string @接口信息
function DisplayBoard:GetInterface(reportid, playerid, objid) return "" end

--- 获取显示板数值属性
--- @param reportid number @回调ID
--- @param playerid number @玩家ID
--- @param objId number @显示板对象ID
--- @param property number @属性类型
--- @return number @数值
function DisplayBoard:GetNumberAttr(reportid, playerid, objId, property) return 0 end

--- 获取显示板文本内容
--- @param reportid number @回调ID
--- @param playerid number @玩家ID
--- @param objId number @显示板对象ID
--- @return string @文本内容
function DisplayBoard:GetText(reportid, playerid, objId) return "" end

--- 获取显示板类型
--- @param reportid number @回调ID
--- @param playerid number @玩家ID
--- @param objid number @显示板对象ID
--- @return number @显示板类型
function DisplayBoard:GetType(reportid, playerid, objid) return 0 end

--- 判断显示板是否可见
--- @param reportid number @回调ID
--- @param playerid number @玩家ID
--- @param objid number @显示板对象ID
--- @return boolean @是否可见
function DisplayBoard:IsVisible(reportid, playerid, objid) return false end

--- 根据配置替换显示板
--- @param ishost boolean @是否主机执行
--- @param playerid number @玩家ID
--- @param objId number @显示板对象ID
--- @param cfg table @显示板配置
--- @return boolean @是否替换成功
function DisplayBoard:ReplaceByCfg(ishost, playerid, objId, cfg) return true end

--- 设置显示板颜色属性
--- @param playerid number @玩家ID
--- @param objId number @显示板对象ID
--- @param property number @属性类型
--- @param color string @颜色值
--- @return boolean @是否设置成功
function DisplayBoard:SetColor(playerid, objId, property, color) return true end

--- 设置显示板图片属性
--- @param playerid number @玩家ID
--- @param objId number @显示板对象ID
--- @param property number @属性类型
--- @param image string @图片资源
--- @return boolean @是否设置成功
function DisplayBoard:SetImage(playerid, objId, property, image) return true end

--- 设置显示板数值属性
--- @param playerid number @玩家ID
--- @param objId number @显示板对象ID
--- @param property number @属性类型
--- @param value number @数值
--- @return boolean @是否设置成功
function DisplayBoard:SetNumberAttr(playerid, objId, property, value) return true end

--- 设置显示板文本内容
--- @param playerid number @玩家ID
--- @param objId number @显示板对象ID
--- @param text string @文本内容
--- @return boolean @是否设置成功
function DisplayBoard:SetText(playerid, objId, text) return true end

--- 设置显示板是否可见
--- @param playerid number @玩家ID
--- @param objid number @显示板对象ID
--- @param visible boolean @是否可见
--- @return boolean @是否设置成功
function DisplayBoard:SetVisible(playerid, objid, visible) return true end

--- 平滑改变显示板数值属性
--- @param playerid number @玩家ID
--- @param objid number @显示板对象ID
--- @param property number @属性类型
--- @param time number @变化时间(秒)
--- @param ptype number @变化曲线类型
--- @param value number @目标数值
--- @return boolean @是否设置成功
function DisplayBoard:SmoothChangeAttr(playerid, objid, property, time, ptype, value) return true end
